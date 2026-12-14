"""Maps Copilot session events to the small JSON events sent to the browser and stored in run history."""

from __future__ import annotations

import asyncio
import json
import re
from datetime import UTC, datetime
from pathlib import Path
from typing import Any
from urllib.parse import quote

from copilot.session_events import (
    AssistantMessageData,
    AssistantMessageDeltaData,
    AssistantUsageData,
    AttachmentBlob,
    SessionErrorData,
    SessionIdleData,
    SessionMode,
    ToolExecutionCompleteData,
    ToolExecutionStartData,
    UserMessageData,
)

from ..security import SecretMasker
from .attachments import attached_files

ARG_PREVIEW_LIMIT = 600
RESULT_PREVIEW_LIMIT = 1200
SCREENSHOT_ID = re.compile(r"[0-9a-f]{32}")
GENERATED_IMAGE_NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,199}\.(?:png|jpe?g|webp|gif)", re.IGNORECASE)
SAVED_IMAGE_PATH = re.compile(
    r"\bsaved_to:\s*(?:[`'\"]([^`'\"]+)[`'\"]|([^\r\n]+))",
    re.IGNORECASE,
)
USER_INPUT_QUESTION_LIMIT = 1000
USER_INPUT_CHOICE_LIMIT = 200
USER_INPUT_MAX_CHOICES = 20


def _preview(value: Any, limit: int, masker: SecretMasker) -> str:
    if value is None:
        return ""
    text = value if isinstance(value, str) else json.dumps(value, ensure_ascii=False, default=str)
    text = masker.mask_text(text)
    return text if len(text) <= limit else text[:limit] + "…"


def posted_at(event: Any) -> dict:
    """When the event happened, as ``{"at": ISO 8601}``; empty when the runtime did not stamp it.

    The chat shows this time (in JST) next to the message, so the browser and the reloaded history agree on it.
    """
    stamp = getattr(event, "timestamp", None)
    if not isinstance(stamp, datetime):
        return {}
    return {"at": (stamp if stamp.tzinfo else stamp.replace(tzinfo=UTC)).isoformat()}


def posted_now() -> dict:
    """The same ``{"at": ...}`` for a message the server shows itself, before its session event arrives."""
    return {"at": datetime.now(UTC).isoformat()}


def extract_chart(result: Any) -> dict | None:
    """Pulls compact chart data (only the x and series columns) out of a simulation tool result."""
    data = _as_dict(result)
    if data is None or not isinstance(data.get("chart"), dict):
        return None
    spec = data["chart"]
    rows = data.get("rows") or data.get("yearly") or []
    x, series = spec.get("x"), [s for s in spec.get("series", []) if isinstance(s, str)]
    if not isinstance(rows, list) or not x or not series:
        return None
    points = [{k: row.get(k) for k in [x, *series]} for row in rows[:200] if isinstance(row, dict)]
    return {"type": spec.get("type"), "x": x, "series": series, "data": points}


def extract_screenshot(result: Any) -> dict | None:
    """Turns a browser_screenshot result into the image URL the chat shows."""
    data = _as_dict(result)
    shot = data.get("screenshot") if data is not None else None
    shot_id = shot.get("id") if isinstance(shot, dict) else None
    if not isinstance(shot_id, str) or not SCREENSHOT_ID.fullmatch(shot_id):
        return None
    return {"url": f"/api/browser/screenshots/{shot_id}"}


def extract_generated_image(result: Any, conversation_id: str) -> dict | None:
    """Returns a conversation-scoped URL for a generated image, never the runtime's filesystem path."""
    data = _as_dict(result)
    saved_to = data.get("saved_to") if data is not None else None
    if not isinstance(saved_to, str):
        text = result if isinstance(result, str) else ""
        match = SAVED_IMAGE_PATH.search(text)
        saved_to = (match.group(1) or match.group(2)) if match else None
    if not isinstance(saved_to, str):
        return None
    path = Path(saved_to.strip().rstrip(".,;:"))
    filename = path.name
    if path.parent.name != "images" or not GENERATED_IMAGE_NAME.fullmatch(filename):
        return None
    return {
        "url": f"/api/conversations/{quote(conversation_id, safe='')}/images/{quote(filename, safe='')}",
        "alt": "AI が生成した画像",
    }


def generated_image_urls(events: list[Any], conversation_id: str) -> set[str]:
    tool_names: dict[str, str] = {}
    urls: set[str] = set()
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
            if image is not None:
                urls.add(image["url"])
    return urls


def _as_dict(result: Any) -> dict | None:
    data = result
    if isinstance(result, str):
        try:
            data = json.loads(result)
        except ValueError:
            return None
    return data if isinstance(data, dict) else None


def subagent_event(event: Any) -> bool:
    """True when the event comes from a sub-agent (``task``) instead of the session's own agent.

    Sub-agents share the session's event stream and are told apart by ``agent_id`` on the envelope; the session's
    own events do not have one. Their tokens are not the answer and their idle/error do not end the turn.
    """
    return bool(getattr(event, "agent_id", None))


async def send_and_wait_own(session: Any, prompt: str) -> None:
    """Send ``prompt`` and wait until the session's own agent goes idle.

    Like ``session.send_and_wait``, but a research sub-agent (``task``) shares the session's event stream and raises
    its own idle/error; those must not end the wait, or an unattended automation would stop at the first sub-agent
    that finishes instead of when its own agent is done. Only a non-sub-agent idle (or error) completes it — the same
    rule the chat turn loop uses via ``subagent_event``. The caller bounds the wait with ``asyncio.wait_for``.
    """
    idle = asyncio.Event()
    failure: list[Exception] = []

    def handler(event: Any) -> None:
        if subagent_event(event):
            return
        data = getattr(event, "data", None)
        if isinstance(data, SessionIdleData) and data.mode != SessionMode.AUTOPILOT:
            idle.set()
        elif isinstance(data, SessionErrorData):
            # Mirror the SDK: surface the error after the wait, never raise from inside the event callback.
            failure.append(RuntimeError(f"Session error: {data.message or str(data)}"))
            idle.set()

    unsubscribe = session.on(handler)
    try:
        await session.send(prompt)
        await idle.wait()
    finally:
        unsubscribe()
    if failure:
        raise failure[0]


def map_event(event: Any, masker: SecretMasker, conversation_id: str = "", tool_name: str | None = None) -> dict | None:
    data = getattr(event, "data", None)
    sub = subagent_event(event)
    match data:
        case AssistantMessageDeltaData() if not sub and not getattr(data, "parent_tool_call_id", None):
            return {"type": "delta", "text": masker.mask_text(data.delta_content or "")}
        case AssistantMessageData() if not sub and not getattr(data, "parent_tool_call_id", None):
            # The deltas carry no time (there is one per token); the answer's bubble is stamped when it is finished.
            return {"type": "message", "content": masker.mask_text(data.content or ""), **posted_at(event)}
        case ToolExecutionStartData():
            # A sub-agent's look-ups are shown like the session's own, so its delegated work stays visible in the chat.
            started = {
                "type": "tool_start",
                "id": data.tool_call_id,
                "name": data.tool_name,
                "args": _preview(data.arguments, ARG_PREVIEW_LIMIT, masker),
            }
            if sub:
                started["subagent"] = True
            return started
        case ToolExecutionCompleteData():
            result = getattr(data.result, "content", None) if data.result is not None else None
            event = {
                "type": "tool_end",
                "id": data.tool_call_id,
                "success": bool(data.success),
                "error": _preview(getattr(data.error, "message", data.error), ARG_PREVIEW_LIMIT, masker),
                "result": (
                    ("画像を生成しました" if data.success else "画像を生成できませんでした")
                    if tool_name == "image_generation"
                    else _preview(result, RESULT_PREVIEW_LIMIT, masker)
                ),
            }
            chart = extract_chart(result)
            if chart:
                event["chart"] = chart
            screenshot = extract_screenshot(result)
            if screenshot:
                event["screenshot"] = screenshot
            if data.success and tool_name == "image_generation":
                image = extract_generated_image(result, conversation_id)
                if image:
                    event["image"] = image
            return event
        case SessionErrorData() if not sub:
            # A sub-agent's failure is reported to the session's agent as the task result; it can carry on.
            return {"type": "error", "message": masker.mask_text(data.message or "エラーが発生しました")}
        case AssistantUsageData():
            return {"type": "usage", "model": data.model}
    return None


def history_from_events(events: list[Any], masker: SecretMasker, conversation_id: str) -> list[dict]:
    """Rebuilds a readable transcript (user/assistant messages, tool calls and clarifications) from session events."""
    messages: list[dict] = []
    user_inputs: dict[str, dict] = {}
    tool_names: dict[str, str] = {}
    tool_messages: dict[str, dict] = {}
    for event in events:
        data = getattr(event, "data", None)
        # A sub-agent's prompt and report are not the conversation: only its tool calls are shown, like live.
        sub = subagent_event(event)
        match data:
            case UserMessageData() if not sub:
                content = data.content or ""
                files = attached_files(content, data.transformed_content)
                message = {"role": "user", "content": masker.mask_text(content), **posted_at(event)}
                images = [
                    {
                        "name": masker.mask_text(a.display_name or "画像"),
                        "kind": "image",
                        **(
                            {
                                "url": (
                                    f"/api/conversations/{quote(conversation_id, safe='')}/attachments/"
                                    f"{quote(a.asset_id, safe='')}"
                                )
                            }
                            if a.asset_id
                            else {}
                        ),
                    }
                    for a in data.attachments or []
                    if isinstance(a, AttachmentBlob) and a.mime_type.startswith("image/")
                ]
                if images or files:
                    message["attachments"] = images + [f | {"name": masker.mask_text(f["name"])} for f in files]
                messages.append(message)
            case AssistantMessageData() if not sub and not getattr(data, "parent_tool_call_id", None) and data.content:
                messages.append({"role": "assistant", "content": masker.mask_text(data.content), **posted_at(event)})
            case ToolExecutionStartData():
                if data.tool_name == "ask_user":
                    request = _as_dict(data.arguments) or {}
                    question = masker.mask_text(str(request.get("question") or "追加の情報を教えてください"))[
                        :USER_INPUT_QUESTION_LIMIT
                    ]
                    raw_choices = request.get("choices")
                    choices = (
                        [
                            masker.mask_text(choice)[:USER_INPUT_CHOICE_LIMIT]
                            for choice in raw_choices
                            if isinstance(choice, str) and choice.strip()
                        ][:USER_INPUT_MAX_CHOICES]
                        if isinstance(raw_choices, list)
                        else []
                    )
                    user_inputs[data.tool_call_id] = {
                        "role": "input",
                        "question": question,
                        "choices": choices,
                        "allow_freeform": request.get("allowFreeform") is not False or not choices,
                    }
                    continue
                call = {
                    "role": "tool",
                    "name": data.tool_name,
                    "args": _preview(data.arguments, ARG_PREVIEW_LIMIT, masker),
                }
                if sub:
                    call["subagent"] = True
                messages.append(call)
                tool_names[data.tool_call_id] = data.tool_name
                tool_messages[data.tool_call_id] = call
            case ToolExecutionCompleteData() if data.tool_call_id in user_inputs:
                request = user_inputs.pop(data.tool_call_id)
                if not data.success:
                    continue
                result = getattr(data.result, "content", None) if data.result is not None else None
                parsed = _as_dict(result)
                answer = parsed.get("answer") if parsed is not None else result
                if isinstance(answer, (dict, list)):
                    answer = json.dumps(answer, ensure_ascii=False, default=str)
                if isinstance(answer, str) and answer.strip():
                    messages.append(request | {"answer": masker.mask_text(answer)})
            case ToolExecutionCompleteData():
                tool_name = tool_names.pop(data.tool_call_id, None)
                tool_message = tool_messages.pop(data.tool_call_id, None)
                if tool_name == "image_generation" and tool_message is not None and data.success:
                    result = getattr(data.result, "content", None) if data.result is not None else None
                    image = extract_generated_image(result, conversation_id)
                    if image:
                        tool_message["image"] = image
    return messages
