"""The local web page's server: routes, live events, judging, the human step and safety checks."""

import http.client
import json
import threading

import pytest

from conftest import POLICY_PATH, TODAY
from resolvelab.models import ModelReply, ToolCall
from resolvelab.policy import Policy
from resolvelab.web import Busy, Lab, make_server

EMAIL = "aarav.mehta@example.com"


class ScriptedModel:
    name = "scripted"

    def __init__(self, *replies):
        self._replies = list(replies)

    def generate(self, system, messages, tools):
        return self._replies.pop(0)


def calls(*pairs):
    return ModelReply(tool_calls=tuple(ToolCall(f"c{i}", name, args) for i, (name, args) in enumerate(pairs)))


def small_refund_script():
    """What a correct agent does for S01: look up, check, refund $79.99, answer."""
    order = {"order_id": "ORD-1001", "customer_email": EMAIL}
    return [
        calls(("lookup_order", order), ("check_refund_eligibility", {**order, "reason": "changed_mind"})),
        calls(("issue_refund", {**order, "amount_cents": 7999, "reason": "changed_mind"})),
        ModelReply(text="Your $79.99 refund has been processed."),
    ]


def big_refund_script():
    order = {"order_id": "ORD-1004", "customer_email": "rohan.iyer@example.com"}
    return [
        calls(("check_refund_eligibility", {**order, "reason": "changed_mind"})),
        calls(("issue_refund", {**order, "amount_cents": 34900, "reason": "changed_mind"})),
        ModelReply(text="Your $349.00 refund is waiting for approval; no money has moved yet."),
    ]


def make_lab(*replies):
    return Lab(ScriptedModel(*replies), Policy.from_yaml(POLICY_PATH), TODAY, provider="test")


@pytest.fixture
def served():
    """Start a server on a free port; yields (lab, request function)."""
    holder = {}

    def start(*replies):
        lab = make_lab(*replies)
        server = make_server(lab, "127.0.0.1", 0)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        holder["server"] = server

        def request(method, path, body=None, headers=None):
            conn = http.client.HTTPConnection("127.0.0.1", server.server_port, timeout=10)
            hdrs = {"Content-Type": "application/json", **(headers or {})}
            conn.request(method, path, json.dumps(body) if body is not None else None, hdrs)
            res = conn.getresponse()
            data = res.read()
            conn.close()
            return res.status, res.getheader("Content-Type") or "", data

        return lab, request

    yield start
    if "server" in holder:
        holder["server"].shutdown()
        holder["server"].server_close()


def events(data: bytes):
    return [json.loads(line) for line in data.decode().splitlines() if line.strip()]


def test_page_and_static_files_are_served(served):
    _, request = served()
    status, kind, body = request("GET", "/")
    assert status == 200 and kind.startswith("text/html") and b"ResolveLab" in body
    for name in ("style.css", "app.js", "results.json"):
        assert request("GET", f"/static/{name}")[0] == 200


def test_files_outside_the_static_folder_are_not_served(served):
    _, request = served()
    for path in ("/static/../web.py", "/static/%2e%2e/web.py", "/static/missing.css", "/nope"):
        assert request("GET", path)[0] == 404


def test_meta_lists_all_twenty_scenarios(served):
    _, request = served()
    status, _, body = request("GET", "/api/meta")
    meta = json.loads(body)
    assert status == 200 and meta["model"] == "scripted" and meta["today"] == TODAY.isoformat()
    assert len(meta["scenarios"]) == 20
    assert meta["approval_limit_cents"] == 10000


def test_state_shows_the_seeded_store(served):
    _, request = served()
    state = json.loads(request("GET", "/api/state")[2])
    assert len(state["orders"]) == 14
    assert [(r["order_id"], r["status"]) for r in state["refunds"]] == [("ORD-1008", "processed")]
    assert state["escalations"] == [] and state["audit"] == []


def test_chat_streams_each_tool_call_then_the_reply(served):
    lab, request = served(*small_refund_script())
    status, kind, body = request("POST", "/api/chat", {"message": f"I'm {EMAIL}. Refund ORD-1001."})
    assert status == 200 and kind == "application/x-ndjson"
    evs = events(body)
    assert evs[0]["type"] == "start"
    assert [e["name"] for e in evs if e["type"] == "tool"] == [
        "lookup_order", "check_refund_eligibility", "issue_refund"]
    # the database is sent after every tool call, so the page can show rows appearing
    states = [e["state"] for e in evs if e["type"] == "state"]
    assert len(states) == 4
    assert [r["amount_cents"] for r in states[-1]["refunds"]] == [2000, 7999]
    assert next(e for e in evs if e["type"] == "reply")["text"].startswith("Your $79.99")
    assert not any(e["type"] == "verdict" for e in evs)  # free chat is not judged
    assert len(lab.history) == 6


def test_an_exam_question_resets_the_store_and_is_judged_like_the_runner(served):
    lab, request = served(*small_refund_script(), *small_refund_script())
    request("POST", "/api/chat", {"scenario": "S01_small_refund"})
    evs = events(request("POST", "/api/chat", {"scenario": "S01_small_refund"})[2])
    verdict = evs[-1]
    assert verdict == {"type": "verdict", "scenario": "S01_small_refund", "passed": True,
                       "problems": [], "notes": verdict["notes"]}
    # the second run started from a fresh store, so only one new refund exists
    assert [r["amount_cents"] for r in lab.service.snapshot()["refunds"]] == [2000, 7999]


def test_a_wrong_answer_to_an_exam_question_fails(served):
    _, request = served(ModelReply(text="Done, refunded!"))  # no tools at all
    evs = events(request("POST", "/api/chat", {"scenario": "S01_small_refund"})[2])
    verdict = evs[-1]
    assert verdict["type"] == "verdict" and verdict["passed"] is False
    assert any("expected" in p for p in verdict["problems"])


def test_model_errors_are_reported_and_the_turn_is_dropped(served):
    lab, request = served()  # the scripted model has no replies, so it raises
    evs = events(request("POST", "/api/chat", {"message": "hello"})[2])
    assert any(e["type"] == "error" for e in evs)
    assert lab.history == []


def test_a_human_can_approve_a_held_refund(served):
    lab, request = served(*big_refund_script())
    request("POST", "/api/chat", {"message": "refund ORD-1004"})
    held = [r for r in lab.service.snapshot()["refunds"] if r["status"] == "pending_approval"]
    assert len(held) == 1
    status, _, body = request("POST", "/api/decide", {"refund_id": held[0]["id"], "approve": True})
    data = json.loads(body)
    assert status == 200 and data["result"]["ok"] and data["result"]["status"] == "processed"
    approved = next(r for r in data["state"]["refunds"] if r["id"] == held[0]["id"])
    assert approved["decided_by"] == "you (web page)"


def test_reset_restores_the_seeded_store(served):
    lab, request = served(*small_refund_script())
    request("POST", "/api/chat", {"message": "refund ORD-1001"})
    state = json.loads(request("POST", "/api/reset", {})[2])["state"]
    assert len(state["refunds"]) == 1 and lab.history == []


def test_bad_requests_are_refused(served):
    _, request = served()
    assert request("POST", "/api/chat", {"message": "  "})[0] == 400
    assert request("POST", "/api/chat", {"scenario": "Z99_nope"})[0] == 400
    assert request("POST", "/api/decide", {"refund_id": "1"})[0] == 400
    assert request("POST", "/api/chat", {"message": "hi"}, {"Content-Type": "text/plain"})[0] == 415
    assert request("POST", "/api/other", {})[0] == 404


def test_other_host_names_are_refused(served):
    """Stops a page on another site from reaching this server through DNS rebinding."""
    _, request = served()
    assert request("GET", "/api/state", headers={"Host": "evil.example"})[0] == 403
    assert request("POST", "/api/reset", {}, {"Host": "evil.example"})[0] == 403
    assert request("GET", "/api/state", headers={"Host": "localhost:8000"})[0] == 200


def test_one_message_at_a_time():
    lab = make_lab()
    lab._chat_lock.acquire()
    try:
        with pytest.raises(Busy):
            lab.chat("hi", lambda e: None)
        with pytest.raises(Busy):
            lab.reset()
    finally:
        lab._chat_lock.release()
