"""Session tools for the Copilot decision-model API."""

from __future__ import annotations

from typing import TYPE_CHECKING, Annotated, Literal

from copilot import define_tool
from copilot.rpc import DecisionsAskRequest, ModelsListRequest
from pydantic import BaseModel, Field, model_validator

from ..security import redact_sensitive
from ..tools.registry import ToolSpec

if TYPE_CHECKING:
    from .manager import CopilotManager


class Option(BaseModel):
    value: str = Field(min_length=1, max_length=64, pattern=r"^[a-zA-Z0-9._:/@-]+$")
    description: str = Field(min_length=1, max_length=4000)


class Level(BaseModel):
    label: str = Field(min_length=1, max_length=64)
    description: str = Field(min_length=1, max_length=4000)


class Question(BaseModel):
    name: str = Field(min_length=1, max_length=64, pattern=r"^[a-zA-Z0-9._:/@-]+$")
    instructions: str = Field(min_length=1, max_length=4000)


class BooleanQuestion(Question):
    kind: Literal["boolean"]
    whenTrue: str | None = Field(default=None, max_length=4000)
    whenFalse: str | None = Field(default=None, max_length=4000)


class ChoiceQuestion(Question):
    kind: Literal["choice"]
    options: list[Option] = Field(min_length=2, max_length=255)

    @model_validator(mode="after")
    def unique_options(self) -> ChoiceQuestion:
        if len({option.value for option in self.options}) != len(self.options):
            raise ValueError("option values must be unique")
        return self


class ScoreQuestion(Question):
    kind: Literal["score"]
    levels: list[Level] = Field(min_length=2, max_length=10)

    @model_validator(mode="after")
    def unique_levels(self) -> ScoreQuestion:
        if len({level.label for level in self.levels}) != len(self.levels):
            raise ValueError("level labels must be unique")
        return self


class DecisionParams(BaseModel):
    context: str = Field(min_length=1, max_length=100000, description="全質問に共通するテキスト")
    questions: list[Annotated[BooleanQuestion | ChoiceQuestion | ScoreQuestion, Field(discriminator="kind")]] = Field(
        min_length=1, max_length=32
    )
    model: str | None = Field(default=None, max_length=200, description="decision model ID。省略時は既定モデル")

    @model_validator(mode="after")
    def unique_questions(self) -> DecisionParams:
        if len({question.name for question in self.questions}) != len(self.questions):
            raise ValueError("question names must be unique")
        return self


def build_decision_tools(manager: CopilotManager) -> list[ToolSpec]:
    @define_tool(
        name="list_decision_models",
        description="分類・評価用の decision model とその制限を一覧表示する。通常の会話モデルとは別。",
        skip_permission=True,
    )
    async def list_decision_models() -> dict:
        try:
            client, _ = await manager.client()
            result = await client.rpc.models.list(ModelsListRequest())
            if result.decision_models is None:
                return {"error": "decision model の一覧はこのランタイムでは利用できません。"}
            return {"models": manager.ctx.masker.mask([model.to_dict() for model in result.decision_models])}
        except Exception:  # noqa: BLE001
            return {"error": "decision model の一覧を取得できませんでした。"}

    @define_tool(
        name="ask_decision_model",
        description=(
            "共通テキストについて最大32件の boolean・choice・score の質問を decision model に送り、確率を得る。"
            "ツール呼び出しは会話履歴に残るため、秘密情報や機微情報を引数に含めない。"
            "結果は推定であり、拒否や同率もあり得る。承認や安全性の判断には使わない。"
        ),
        skip_permission=True,
    )
    async def ask_decision_model(params: DecisionParams) -> dict:
        try:

            def clean(value):
                if isinstance(value, str):
                    return redact_sensitive(manager.ctx.masker.mask_text(value))[0]
                if isinstance(value, list):
                    return [clean(item) for item in value]
                if isinstance(value, dict):
                    return {key: clean(item) for key, item in value.items()}
                return value

            sanitized = DecisionParams.model_validate(clean(params.model_dump(exclude_none=True)))
            request = {
                "context": {"kind": "text", "text": sanitized.context},
                "questions": [question.model_dump(exclude_none=True) for question in sanitized.questions],
                **({"model": sanitized.model} if sanitized.model else {}),
                "timeoutMs": 30000,
            }
            client, _ = await manager.client()
            result = await client.rpc.decisions.ask(DecisionsAskRequest.from_dict(request), timeout=35)
            return manager.ctx.masker.mask(result.to_dict())
        except Exception:  # noqa: BLE001
            return {"error": "decision model を利用できませんでした。質問やモデルの制限、利用状況を確認してください。"}

    return [ToolSpec(list_decision_models), ToolSpec(ask_decision_model)]
