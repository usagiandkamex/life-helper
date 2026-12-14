from __future__ import annotations

import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from copilot import ToolInvocation
from copilot.rpc import ServerDecisionsApi
from pydantic import ValidationError

from life_helper.copilot_integration.decision_tools import DecisionParams, build_decision_tools
from life_helper.copilot_integration.manager import CopilotManager


def questions():
    return [
        {"name": "urgent", "kind": "boolean", "instructions": "緊急ですか"},
        {
            "name": "route",
            "kind": "choice",
            "instructions": "どちらですか",
            "options": [{"value": "a", "description": "A"}, {"value": "b", "description": "B"}],
        },
        {
            "name": "score",
            "kind": "score",
            "instructions": "評価してください",
            "levels": [{"label": "low", "description": "低"}, {"label": "high", "description": "高"}],
        },
    ]


async def invoke(tool, arguments):
    result = await tool.handler(ToolInvocation(arguments=arguments))
    return json.loads(result.text_result_for_llm)


@pytest.mark.parametrize("automation", [False, True])
async def test_decision_tools_use_own_manager_and_keep_probabilities(ctx, automation):
    manager = CopilotManager(ctx, ctx.settings.copilot_chat_dir, automation=automation)
    answers = [
        {"name": "urgent", "kind": "boolean", "probability": 0.7},
        {"name": "route", "kind": "choice", "value": "a", "tied": True, "probabilities": []},
        {"name": "score", "kind": "refused"},
    ]
    wire = SimpleNamespace(request=AsyncMock(return_value={"model": "decision", "answers": answers, "latencyMs": 1}))
    client = SimpleNamespace(rpc=SimpleNamespace(decisions=ServerDecisionsApi(wire)))
    manager.client = AsyncMock(return_value=(client, 0))
    tool = next(
        s.tool for s in manager.build_session_tools(allow_write=False)[0] if s.tool.name == "ask_decision_model"
    )
    result = await invoke(tool, {"context": "説明", "questions": questions(), "model": "decision"})

    assert result["answers"] == answers
    assert wire.request.await_args.args[0] == "decisions.ask"
    request = wire.request.await_args.args[1]
    assert request["context"] == {"kind": "text", "text": "説明"}
    assert request["questions"] == questions()
    assert request["model"] == "decision"
    assert request["timeoutMs"] == 30000


async def test_masks_before_sending_and_hides_rpc_errors(ctx):
    ctx.masker.add("secret-example")
    response = SimpleNamespace(to_dict=lambda: {"model": "decision", "answers": [], "extra": "secret-example"})
    ask = AsyncMock(return_value=response)
    manager = SimpleNamespace(
        ctx=ctx,
        client=AsyncMock(return_value=(SimpleNamespace(rpc=SimpleNamespace(decisions=SimpleNamespace(ask=ask))), 0)),
    )
    tool = build_decision_tools(manager)[1].tool
    result = await invoke(
        tool,
        {
            "context": "secret-example パスワード: hello123",
            "questions": [{"name": "q", "kind": "boolean", "instructions": "secret-example ですか"}],
        },
    )
    sent = json.dumps(ask.await_args.args[0].to_dict(), ensure_ascii=False)
    assert "secret-example" not in sent
    assert "hello123" not in sent
    assert result["extra"] == "***"
    ask.side_effect = RuntimeError("secret-example")
    result = await invoke(tool, {"context": "hello", "questions": questions()})
    assert "error" in result
    assert "secret-example" not in str(result)


@pytest.mark.parametrize(
    "question_list",
    [
        [
            {"name": number, "kind": "boolean", "instructions": "check"}
            for number in ("4111111111111111", "5555555555554444")
        ],
        [
            {
                "name": "choice",
                "kind": "choice",
                "instructions": "check",
                "options": [
                    {"value": number, "description": "check"} for number in ("4111111111111111", "5555555555554444")
                ],
            }
        ],
        [
            {
                "name": "score",
                "kind": "score",
                "instructions": "check",
                "levels": [
                    {"label": number, "description": "check"} for number in ("4111111111111111", "5555555555554444")
                ],
            }
        ],
        [{"name": "4111111111111111", "kind": "boolean", "instructions": "check"}],
    ],
)
async def test_rejects_identifiers_invalid_after_redaction(ctx, question_list):
    manager = SimpleNamespace(ctx=ctx, client=AsyncMock())
    tool = build_decision_tools(manager)[1].tool

    result = await invoke(tool, {"context": "check", "questions": question_list})

    assert "error" in result
    manager.client.assert_not_awaited()


async def test_model_discovery_is_separate_and_unavailable_is_not_empty(ctx):
    model = SimpleNamespace(to_dict=lambda: {"id": "decision", "limits": {"maxQuestions": 32}})
    listing = AsyncMock(return_value=SimpleNamespace(decision_models=[model]))
    client = SimpleNamespace(rpc=SimpleNamespace(models=SimpleNamespace(list=listing)))
    manager = SimpleNamespace(ctx=ctx, client=AsyncMock(return_value=(client, 0)))
    tool = build_decision_tools(manager)[0].tool
    assert await invoke(tool, {}) == {"models": [{"id": "decision", "limits": {"maxQuestions": 32}}]}
    listing.return_value.decision_models = None
    assert "error" in await invoke(tool, {})
    listing.return_value.decision_models = []
    assert await invoke(tool, {}) == {"models": []}


def test_invalid_questions_are_rejected():
    q = questions()
    with pytest.raises(ValidationError):
        DecisionParams(context="x", questions=q * 11)
    with pytest.raises(ValidationError):
        DecisionParams(context="x", questions=[q[0], q[0]])
    with pytest.raises(ValidationError):
        DecisionParams(context="x", questions=[{**q[1], "options": [q[1]["options"][0]] * 2}])
    with pytest.raises(ValidationError):
        DecisionParams(context="x", questions=[{**q[2], "levels": [q[2]["levels"][0]] * 2}])
