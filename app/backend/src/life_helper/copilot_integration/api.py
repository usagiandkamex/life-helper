"""HTTP API for conversations, turns (SSE), models and memory organisation."""

from __future__ import annotations

import asyncio
import base64
import binascii
import stat
from dataclasses import asdict
from pathlib import Path
from typing import Literal
from urllib.parse import quote

from copilot.session_events import (
    AttachmentBlob,
    SessionBinaryAssetData,
    ToolExecutionCompleteData,
    ToolExecutionStartData,
    UserMessageData,
)
from fastapi import APIRouter, Depends, Header, HTTPException, status
from fastapi.responses import Response, StreamingResponse
from pydantic import BaseModel, Field, model_validator

from ..auth import CurrentUser, require_user
from ..context import AppContext, get_ctx
from ..security import SENSITIVE_LABELS, detect_sensitive
from .attachments import (
    ATTACHMENT_ONLY_PROMPT,
    MAX_ATTACHMENTS,
    AttachmentError,
    PreparedAttachments,
    image_type,
    prepare_attachments,
)
from .events import GENERATED_IMAGE_NAME, extract_generated_image, history_from_events, posted_now, subagent_event
from .manager import NoTokenError, SessionStateError
from .turns import (
    ApprovalNotFoundError,
    ApprovalResolvedError,
    TurnBusyError,
    TurnNotFoundError,
    UserInputInvalidError,
    UserInputNotFoundError,
    UserInputResolvedError,
    WaitingLimitError,
)

router = APIRouter(prefix="/api")

# One typed (or pasted) message: long enough for an error log or a stack trace. Up to MAX_TEXT_CHARS of text
# taken from the files attached to the same message is appended to it. The composer checks the same number
# before sending.
MAX_PROMPT_CHARS = 50_000

ORGANIZE_PROMPT = (
    "memory-keeper スキルに従って、知識ベースの memories/ を見直してください。"
    "重複している内容は統合し、古くなった情報は更新し、INDEX.md の目次を整えてください。"
    "最後に、変更したファイルと変更内容を一覧で報告してください。"
)


class CreateConversation(BaseModel):
    title: str = ""
    model: str | None = None


class UpdateConversation(BaseModel):
    title: str | None = Field(default=None, max_length=120)
    model: str | None = None


class AttachmentBody(BaseModel):
    name: str = Field(min_length=1, max_length=255)
    data: str = Field(min_length=1)  # base64


class TurnBody(BaseModel):
    prompt: str = Field(default="", max_length=MAX_PROMPT_CHARS)
    model: str | None = None
    confirm_sensitive: bool = False
    attachments: list[AttachmentBody] = Field(default_factory=list, max_length=MAX_ATTACHMENTS)
    # Sent while the conversation answers: "now" joins the answer in progress, "later" waits until it is finished.
    # A conversation that is not answering (any more) starts a turn with it as usual.
    mode: Literal["now", "later"] | None = None

    @model_validator(mode="after")
    def _not_empty(self) -> TurnBody:
        if not self.prompt.strip() and not self.attachments:
            raise ValueError("a prompt or an attachment is required")
        return self


class ApprovalBody(BaseModel):
    decision: Literal["approve", "approve_all", "reject"]


class UserInputBody(BaseModel):
    answer: str = Field(default="", max_length=MAX_PROMPT_CHARS)
    freeform: bool = False
    choice_index: int | None = Field(default=None, ge=0)
    confirm_sensitive: bool = False


def _reauth() -> HTTPException:
    return HTTPException(status.HTTP_409_CONFLICT, {"code": "reauth", "message": "GitHub への再ログインが必要です"})


def _sensitive_data_error(kinds: list[str], where: str = "") -> HTTPException:
    return HTTPException(
        status.HTTP_422_UNPROCESSABLE_CONTENT,
        {
            "code": "sensitive_data",
            "kinds": kinds,
            "message": f"機微情報の可能性があります{where}: " + "、".join(SENSITIVE_LABELS[k] for k in kinds),
        },
    )


@router.get("/models")
async def models(user: CurrentUser = Depends(require_user), ctx: AppContext = Depends(get_ctx)) -> dict:
    try:
        items = await ctx.copilot.list_models()
    except NoTokenError as e:
        raise _reauth() from e
    return {"default": ctx.settings.default_model, "models": items}


@router.get("/conversations")
def list_conversations(user: CurrentUser = Depends(require_user), ctx: AppContext = Depends(get_ctx)) -> list[dict]:
    return [asdict(c) | {"busy": ctx.turns.busy(c.id)} for c in ctx.extras["conversations"].list()]


@router.post("/conversations")
def create_conversation(
    body: CreateConversation, user: CurrentUser = Depends(require_user), ctx: AppContext = Depends(get_ctx)
) -> dict:
    conv = ctx.extras["conversations"].create(body.title.strip()[:120], body.model or ctx.settings.default_model)
    return asdict(conv)


@router.patch("/conversations/{conversation_id}")
def update_conversation(
    conversation_id: str,
    body: UpdateConversation,
    user: CurrentUser = Depends(require_user),
    ctx: AppContext = Depends(get_ctx),
) -> dict:
    conv = ctx.extras["conversations"].update(conversation_id, title=body.title, model=body.model)
    if conv is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "conversation not found")
    return asdict(conv)


@router.delete("/conversations/{conversation_id}")
async def delete_conversation(
    conversation_id: str, user: CurrentUser = Depends(require_user), ctx: AppContext = Depends(get_ctx)
) -> dict:
    conv = ctx.extras["conversations"].get(conversation_id)
    if conv is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "conversation not found")
    try:
        async with ctx.turns.reserve(conversation_id):
            if conv.started:
                await ctx.copilot.delete_session(conversation_id)
            ctx.extras["conversations"].delete(conversation_id)
    except TurnBusyError as e:
        raise HTTPException(status.HTTP_409_CONFLICT, "the conversation is answering; wait until it finishes") from e
    except NoTokenError as e:
        raise _reauth() from e
    except SessionStateError as e:
        raise HTTPException(status.HTTP_500_INTERNAL_SERVER_ERROR, str(e)) from e
    return {"ok": True}


@router.get("/conversations/{conversation_id}/messages")
async def conversation_messages(
    conversation_id: str, user: CurrentUser = Depends(require_user), ctx: AppContext = Depends(get_ctx)
) -> dict:
    conv = ctx.extras["conversations"].get(conversation_id)
    if conv is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "conversation not found")
    if ctx.turns.active_turn_id(conversation_id) is not None:
        # Do not touch the live session while it answers; the client re-attaches to the running turn instead.
        return {"messages": [], "busy": True, "turn_id": ctx.turns.active_turn_id(conversation_id)}
    # Messages the last turn could not send, for a client that was not following it when it ended.
    unsent = ctx.turns.unsent(conversation_id)
    if not conv.started:
        return {"messages": [], "busy": False, "unsent": unsent}
    try:
        events = await _shared_events(ctx, conversation_id, conv.model)
    except TurnBusyError:
        return {"messages": [], "busy": True, "turn_id": ctx.turns.active_turn_id(conversation_id)}
    except NoTokenError as e:
        raise _reauth() from e
    except SessionStateError as e:
        raise HTTPException(status.HTTP_500_INTERNAL_SERVER_ERROR, str(e)) from e
    return {
        "messages": history_from_events(events, ctx.masker, conversation_id),
        "busy": False,
        "unsent": unsent,
    }


async def _shared_events(ctx: AppContext, conversation_id: str, model: str) -> list:
    """Share in-flight event reads between history and image requests. The read itself still reserves the
    conversation, so it never overlaps a turn or a deletion."""
    reads: dict[str, asyncio.Task] = ctx.extras.setdefault("history_reads", {})
    task = reads.get(conversation_id)
    if task is None:

        async def read() -> list:
            try:
                async with ctx.turns.reserve(conversation_id):
                    # The read starts later than the request looked the conversation up: it may be gone by now, and
                    # opening it again would bring its session back.
                    if ctx.extras["conversations"].get(conversation_id) is None:
                        raise HTTPException(status.HTTP_404_NOT_FOUND, "conversation not found")
                    active = await ctx.copilot.open_session(conversation_id, model=model, resume=True)
                    return await active.session.get_events()
            finally:
                reads.pop(conversation_id, None)

        task = reads[conversation_id] = asyncio.create_task(read())
    # A request that goes away does not cancel the read the others wait for.
    return await asyncio.shield(task)


@router.get("/conversations/{conversation_id}/attachments/{asset_id}")
async def conversation_attachment(
    conversation_id: str,
    asset_id: str,
    user: CurrentUser = Depends(require_user),
    ctx: AppContext = Depends(get_ctx),
) -> Response:
    conv = ctx.extras["conversations"].get(conversation_id)
    if conv is None or not conv.started:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "attachment not found")
    try:
        events = await _shared_events(ctx, conversation_id, conv.model)
    except TurnBusyError as e:
        raise HTTPException(
            status.HTTP_409_CONFLICT, "the conversation is answering; wait until it finishes"
        ) from e
    except NoTokenError as e:
        raise _reauth() from e
    except SessionStateError as e:
        raise HTTPException(status.HTTP_500_INTERNAL_SERVER_ERROR, str(e)) from e

    referenced = any(
        isinstance(data, UserMessageData)
        and not subagent_event(event)
        and any(
            isinstance(attachment, AttachmentBlob)
            and attachment.asset_id == asset_id
            and attachment.mime_type.startswith("image/")
            for attachment in data.attachments or []
        )
        for event in events
        if (data := getattr(event, "data", None)) is not None
    )
    asset = next(
        (
            data
            for event in events
            if isinstance((data := getattr(event, "data", None)), SessionBinaryAssetData) and data.asset_id == asset_id
        ),
        None,
    )
    if (
        not referenced
        or asset is None
        or asset.byte_length > ctx.settings.upload_max_bytes
        or len(asset.data) != (asset.byte_length + 2) // 3 * 4
    ):
        raise HTTPException(status.HTTP_404_NOT_FOUND, "attachment not found")
    try:
        content = base64.b64decode(asset.data, validate=True)
    except (binascii.Error, ValueError):
        raise HTTPException(status.HTTP_404_NOT_FOUND, "attachment not found") from None
    detected_type = image_type(content)
    if len(content) != asset.byte_length or detected_type is None or detected_type != asset.mime_type:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "attachment not found")
    return Response(
        content,
        media_type=detected_type,
        headers={"Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"},
    )


def _generated_image_file(
    base_dir: Path, conversation_id: str, filename: str, max_bytes: int
) -> tuple[bytes, str] | None:
    if not GENERATED_IMAGE_NAME.fullmatch(filename):
        return None
    state_root = base_dir / "session-state"
    session_dir = state_root / conversation_id
    image_dir = session_dir / "images"
    image_path = image_dir / filename
    try:
        if state_root.is_symlink() or session_dir.is_symlink() or image_dir.is_symlink() or image_path.is_symlink():
            return None
        resolved_state = state_root.resolve(strict=True)
        resolved_session = session_dir.resolve(strict=True)
        resolved_images = image_dir.resolve(strict=True)
        resolved_image = image_path.resolve(strict=True)
        if (
            resolved_session.parent != resolved_state
            or resolved_images.parent != resolved_session
            or resolved_image.parent != resolved_images
        ):
            return None
        info = resolved_image.stat()
        if not stat.S_ISREG(info.st_mode) or info.st_size > max_bytes:
            return None
        content = resolved_image.read_bytes()
    except OSError:
        return None
    detected_type = image_type(content)
    if not content or detected_type is None or len(content) > max_bytes:
        return None
    return content, detected_type


@router.get("/conversations/{conversation_id}/images/{filename}")
async def conversation_generated_image(
    conversation_id: str,
    filename: str,
    user: CurrentUser = Depends(require_user),
    ctx: AppContext = Depends(get_ctx),
) -> Response:
    conv = ctx.extras["conversations"].get(conversation_id)
    if conv is None or not conv.started:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "image not found")
    image_url = (
        f"/api/conversations/{quote(conversation_id, safe='')}/images/{quote(filename, safe='')}"
        if GENERATED_IMAGE_NAME.fullmatch(filename)
        else None
    )
    active_id = ctx.turns.active_turn_id(conversation_id)
    active_turn = ctx.turns.get(active_id) if active_id else None
    if active_turn is not None:
        referenced = any(
            event.get("type") == "tool_end"
            and isinstance(event.get("image"), dict)
            and event["image"].get("url") == image_url
            for event in active_turn.events
        )
    else:
        try:
            events = await _shared_events(ctx, conversation_id, conv.model)
        except TurnBusyError as e:
            raise HTTPException(
                status.HTTP_409_CONFLICT, "the conversation is answering; wait until it finishes"
            ) from e
        except NoTokenError as e:
            raise _reauth() from e
        except SessionStateError as e:
            raise HTTPException(status.HTTP_500_INTERNAL_SERVER_ERROR, str(e)) from e

        tool_names: dict[str, str] = {}
        referenced = False
        for event in events:
            data = getattr(event, "data", None)
            if isinstance(data, ToolExecutionStartData):
                tool_names[data.tool_call_id] = data.tool_name
            elif isinstance(data, ToolExecutionCompleteData):
                tool_name = tool_names.pop(data.tool_call_id, None)
                result = getattr(data.result, "content", None) if data.result is not None else None
                image = (
                    extract_generated_image(result, conversation_id)
                    if data.success and tool_name == "image_generation"
                    else None
                )
                if image is not None and image["url"] == image_url:
                    referenced = True
                    break
    if not referenced:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "image not found")
    file = await asyncio.to_thread(
        _generated_image_file,
        ctx.copilot.base_dir,
        conversation_id,
        filename,
        ctx.settings.upload_max_bytes,
    )
    if file is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "image not found")
    content, detected_type = file
    return Response(
        content,
        media_type=detected_type,
        headers={"Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"},
    )


async def _start_turn(
    ctx: AppContext,
    conversation_id: str,
    prompt: str,
    model: str | None,
    attachments: PreparedAttachments | None = None,
) -> dict:
    conv = ctx.extras["conversations"].get(conversation_id)
    if conv is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "conversation not found")
    if not ctx.github_token():
        raise _reauth()
    attachments = attachments or PreparedAttachments()
    lines = prompt.strip().splitlines()
    if conv.title == "新しい会話":
        title = lines[0] if lines else attachments.items[0]["name"]
        ctx.extras["conversations"].update(conversation_id, title=title[:40])
    shown = prompt if lines else ATTACHMENT_ONLY_PROMPT
    try:
        turn = await ctx.turns.start(
            conversation_id,
            shown + attachments.text,
            model or conv.model,
            attachments=attachments.blobs,
            # Only the typed text is shown in the timeline: the file blocks stay out of the stored message.
            display_prompt=shown if attachments.text else None,
        )
    except TurnBusyError as e:
        raise HTTPException(status.HTTP_409_CONFLICT, "the conversation is already answering") from e
    return {
        "turn_id": turn.id,
        "conversation_id": conversation_id,
        # at: the time the chat shows on the message until the history is read again from the session.
        "message": {"content": shown, "attachments": attachments.items, **posted_now()},
    }


NO_VISION = "選択中のモデルは画像を読み取れません。画像に対応したモデルを選んでください"
# A message sent while the conversation answers joins that answer, so the answering model reads its images.
NO_VISION_WHILE_ANSWERING = (
    "回答中のモデルは画像を読み取れません。回答が終わってから、画像に対応したモデルを選んで送信してください"
)


async def _model_lacks_vision(ctx: AppContext, model: str) -> bool:
    # The runtime would drop the image with an English error after the turn started; check before sending.
    try:
        models = await ctx.copilot.list_models()
    except Exception:  # noqa: BLE001 - the turn itself reports connection and sign-in problems
        return False
    info = next((m for m in models if m["id"] == model), None)
    return info is not None and info.get("vision") is False


async def _reject_images_without_vision(ctx: AppContext, model: str, message: str = NO_VISION) -> None:
    if await _model_lacks_vision(ctx, model):
        raise HTTPException(status.HTTP_400_BAD_REQUEST, {"code": "no_vision", "message": message})


@router.post("/conversations/{conversation_id}/turns")
async def start_turn(
    conversation_id: str, body: TurnBody, user: CurrentUser = Depends(require_user), ctx: AppContext = Depends(get_ctx)
) -> dict:
    conv = ctx.extras["conversations"].get(conversation_id)
    if conv is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "conversation not found")
    try:
        prepared = await asyncio.to_thread(
            prepare_attachments, [(a.name, a.data) for a in body.attachments], max_bytes=ctx.settings.upload_max_bytes
        )
    except AttachmentError as e:
        raise HTTPException(e.status_code, str(e)) from e
    kinds = detect_sensitive(f"{body.prompt}\n\n{prepared.raw_text}")
    if kinds and not body.confirm_sensitive:
        where = "（添付ファイルを含む）" if detect_sensitive(prepared.raw_text) else ""
        raise _sensitive_data_error(kinds, where)
    if body.mode is not None:
        answering = ctx.turns.answering(conversation_id)
        if answering is not None:
            # The message joins this turn's answer, so the answering model reads its images. Look up that model's
            # vision support, then act only while it is still the answering turn: if it ended while we awaited, fall
            # through to start a new turn (which checks the chosen model itself) rather than queueing or rejecting.
            blind = bool(prepared.blobs) and await _model_lacks_vision(ctx, answering.model)
            if ctx.turns.answering(conversation_id) is answering:
                if blind:
                    raise HTTPException(
                        status.HTTP_400_BAD_REQUEST,
                        {"code": "no_vision", "message": NO_VISION_WHILE_ANSWERING},
                    )
                try:
                    added = ctx.turns.add_message(conversation_id, body.prompt, body.mode, prepared, expected=answering)
                except WaitingLimitError as e:
                    raise HTTPException(status.HTTP_409_CONFLICT, {"code": "waiting_limit", "message": str(e)}) from e
                if added is not None:
                    turn, message = added
                    return {"turn_id": turn.id, "conversation_id": conversation_id, "message_id": message.id}
    # Not answering (any more): start a new turn, which checks the chosen model's vision itself.
    model = body.model or conv.model
    if prepared.blobs:
        await _reject_images_without_vision(ctx, model)
    return await _start_turn(ctx, conversation_id, body.prompt, model, prepared)


@router.get("/turns/{turn_id}")
async def turn_status(
    turn_id: str, user: CurrentUser = Depends(require_user), ctx: AppContext = Depends(get_ctx)
) -> dict:
    """Checks retained attachments without opening a session or reading its history."""
    turn = ctx.turns.get(turn_id)
    if turn is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "turn not found (it may have expired)")
    return {"done": turn.done, "unread_ids": [m.id for m in turn.follow_ups if m.unsent]}


@router.get("/turns/{turn_id}/events")
async def turn_events(
    turn_id: str,
    last_event_id: str | None = Header(default=None, alias="Last-Event-ID"),
    user: CurrentUser = Depends(require_user),
    ctx: AppContext = Depends(get_ctx),
) -> StreamingResponse:
    turn = ctx.turns.get(turn_id)
    if turn is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "turn not found (it may have expired)")
    try:
        last = int(last_event_id) if last_event_id is not None else -1
    except ValueError:
        last = -1
    return StreamingResponse(
        ctx.turns.stream(turn, last),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-store", "X-Accel-Buffering": "no"},
    )


@router.post("/turns/{turn_id}/abort")
async def abort_turn(
    turn_id: str, user: CurrentUser = Depends(require_user), ctx: AppContext = Depends(get_ctx)
) -> dict:
    return {"aborted": await ctx.turns.abort(turn_id)}


@router.delete("/turns/{turn_id}/queue/{message_id}")
async def cancel_queued_message(
    turn_id: str, message_id: str, user: CurrentUser = Depends(require_user), ctx: AppContext = Depends(get_ctx)
) -> dict:
    """Cancels a 「あとで送信」 message; removed is false once it has been sent or the turn is ending."""
    try:
        return {"removed": ctx.turns.unqueue(turn_id, message_id)}
    except TurnNotFoundError as e:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "turn not found (it may have expired)") from e


@router.post("/turns/{turn_id}/approvals/{approval_id}")
async def decide_approval(
    turn_id: str,
    approval_id: str,
    body: ApprovalBody,
    user: CurrentUser = Depends(require_user),
    ctx: AppContext = Depends(get_ctx),
) -> dict:
    try:
        result = ctx.turns.resolve_approval(turn_id, approval_id, body.decision)
    except ApprovalNotFoundError as e:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "approval not found (it may have expired)") from e
    except ApprovalResolvedError as e:
        raise HTTPException(status.HTTP_409_CONFLICT, {"code": "resolved", "status": str(e)}) from e
    return {"status": result}


@router.post("/turns/{turn_id}/inputs/{input_id}")
async def answer_user_input(
    turn_id: str,
    input_id: str,
    body: UserInputBody,
    user: CurrentUser = Depends(require_user),
    ctx: AppContext = Depends(get_ctx),
) -> dict:
    if body.freeform and not body.confirm_sensitive:
        kinds = detect_sensitive(body.answer)
        if kinds:
            raise _sensitive_data_error(kinds)
    try:
        ctx.turns.resolve_user_input(turn_id, input_id, body.answer, body.freeform, body.choice_index)
    except UserInputNotFoundError as e:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "question not found (it may have expired)") from e
    except UserInputResolvedError as e:
        raise HTTPException(status.HTTP_409_CONFLICT, "question has already been answered") from e
    except UserInputInvalidError as e:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, str(e)) from e
    return {"ok": True}


@router.post("/memories/organize")
async def organize_memories(user: CurrentUser = Depends(require_user), ctx: AppContext = Depends(get_ctx)) -> dict:
    conv = ctx.extras["conversations"].create("メモリの整理", ctx.settings.default_model)
    return await _start_turn(ctx, conv.id, ORGANIZE_PROMPT, None)
