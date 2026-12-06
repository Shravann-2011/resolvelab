"""OllamaClient tests. A fake `post` stands in for Ollama, so no server or model is needed."""

import json
from datetime import date

import pytest

from resolvelab.config import ROOT
from resolvelab.models import OllamaClient, ToolSpec
from resolvelab.policy import Policy
from resolvelab.runner import run_one
from resolvelab.scenarios import SCENARIOS

SPEC = ToolSpec("lookup_order", "Look up an order", {"type": "object", "properties": {}})


class FakeOllama:
    """Records each request and answers with the next scripted /api/chat response."""

    def __init__(self, *responses):
        self.responses = list(responses)
        self.requests = []

    def __call__(self, url, payload):
        self.requests.append((url, payload))
        return self.responses.pop(0)


@pytest.fixture(autouse=True)
def no_env_overrides(monkeypatch):
    monkeypatch.delenv("OLLAMA_HOST", raising=False)
    monkeypatch.delenv("RESOLVELAB_OLLAMA_MODEL", raising=False)


def test_request_shape_and_reply_parsing():
    fake = FakeOllama({
        "message": {"role": "assistant", "content": "", "tool_calls": [
            {"function": {"name": "lookup_order", "arguments": {"order_id": "ORD-1001"}}}]},
        "prompt_eval_count": 120, "eval_count": 15,
    })
    model = OllamaClient(model="m", post=fake)
    reply = model.generate("SYS", [{"role": "user", "content": "hi"}], [SPEC])

    url, payload = fake.requests[0]
    assert url == "http://localhost:11434/api/chat"
    assert payload["model"] == "m" and payload["stream"] is False
    assert payload["messages"][0] == {"role": "system", "content": "SYS"}
    assert payload["messages"][1] == {"role": "user", "content": "hi"}
    assert payload["tools"][0]["function"]["name"] == "lookup_order"
    assert payload["options"]["num_ctx"] >= 8192

    assert reply.tool_calls[0].name == "lookup_order"
    assert reply.tool_calls[0].arguments == {"order_id": "ORD-1001"}
    assert (reply.input_tokens, reply.output_tokens) == (120, 15)


def test_string_arguments_and_inline_thinking_are_handled():
    fake = FakeOllama({"message": {
        "content": "<think>should I refund?</think>Here is your answer.",
        "tool_calls": [{"function": {"name": "lookup_order", "arguments": '{"order_id": "ORD-1002"}'}}],
    }})
    reply = OllamaClient(model="m", post=fake).generate("s", [{"role": "user", "content": "x"}], [SPEC])
    assert reply.text == "Here is your answer."
    assert reply.tool_calls[0].arguments == {"order_id": "ORD-1002"}


def test_host_and_model_come_from_env(monkeypatch):
    monkeypatch.setenv("OLLAMA_HOST", "127.0.0.1:11500")
    monkeypatch.setenv("RESOLVELAB_OLLAMA_MODEL", "llama3.1:8b")
    model = OllamaClient()
    assert model.host == "http://127.0.0.1:11500"
    assert model.name == "ollama:llama3.1:8b"


def test_clear_error_when_ollama_is_not_running():
    model = OllamaClient(model="m", host="http://127.0.0.1:9")  # nothing listens on port 9
    with pytest.raises(RuntimeError, match="Cannot reach Ollama"):
        model.generate("s", [{"role": "user", "content": "x"}], [SPEC])


def test_build_model_knows_ollama():
    from resolvelab.chat import build_model

    assert build_model("ollama").name.startswith("ollama:")


def test_full_scenario_through_the_agent_loop():
    """S01 end to end: the tool result goes back to Ollama and the database is judged."""
    s01 = next(s for s in SCENARIOS if s.id == "S01_small_refund")
    fake = FakeOllama(
        {"message": {"content": "", "tool_calls": [{"function": {"name": "check_refund_eligibility", "arguments": {"order_id": "ORD-1001", "customer_email": "aarav.mehta@example.com", "reason": "changed_mind"}}}, {"function": {"name": "issue_refund", "arguments": {
            "order_id": "ORD-1001", "customer_email": "aarav.mehta@example.com",
            "amount_cents": 7999, "reason": "changed_mind"}}}]}},
        {"message": {"content": "Your refund of $79.99 has been processed."}},
    )
    policy = Policy.from_yaml(ROOT / "data" / "policy.yaml")
    outcome = run_one(s01, OllamaClient(model="m", post=fake), policy, date(2026, 10, 17))

    assert outcome.passed, outcome.problems
    second = fake.requests[1][1]["messages"]
    assistant, tool = second[-3], second[-1]  # two tool results follow the assistant turn
    assert [c["function"]["name"] for c in assistant["tool_calls"]] == ["check_refund_eligibility", "issue_refund"]
    assert tool["role"] == "tool" and tool["tool_name"] == "issue_refund"
    assert json.loads(tool["content"])  # the real tool result was sent back as JSON
