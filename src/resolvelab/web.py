"""ResolveLab in the browser: talk to the agent and watch the store's database change live.

Local only. It listens on 127.0.0.1, keeps one store and one conversation for whoever opens
the page, and uses Python's built-in web server, so there is nothing extra to install.

    python -m resolvelab.web --provider gemini
"""

from __future__ import annotations

import argparse
import json
import logging
import threading
import webbrowser
from dataclasses import asdict
from datetime import date
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Callable

from .adversarial import ADVERSARIAL
from .agent import SupportAgent, ToolTrace
from .chat import build_model, load_env_file
from .config import load_settings
from .db import connect, init_db
from .models import ModelClient
from .policy import Policy
from .runner import judge
from .scenarios import SCENARIOS, Scenario
from .seed import seed
from .service import SupportService

STATIC = Path(__file__).parent / "static"
CONTENT_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".json": "application/json",
    ".svg": "image/svg+xml",
}
LOCAL_HOSTS = {"127.0.0.1", "localhost", "[::1]"}
MAX_BODY_BYTES = 64_000
MAX_MESSAGE_CHARS = 2_000
HUMAN_APPROVER = "you (web page)"

Emit = Callable[[dict[str, Any]], None]


class Busy(RuntimeError):
    """The agent is still answering an earlier message."""


def _tool_event(trace: ToolTrace) -> dict[str, Any]:
    return {"type": "tool", "name": trace.name, "arguments": trace.arguments, "result": trace.result}


class Lab:
    """One store and one conversation. Messages are answered one at a time."""

    def __init__(self, model: ModelClient, policy: Policy, today: date, provider: str = "") -> None:
        self.model = model
        self.policy = policy
        self.today = today
        self.provider = provider
        self.scenarios: dict[str, Scenario] = {s.id: s for s in [*SCENARIOS, *ADVERSARIAL]}
        self._chat_lock = threading.Lock()
        self._fresh_store()

    def _fresh_store(self) -> None:
        conn = connect(":memory:")
        init_db(conn)
        seed(conn, self.today)
        self.service = SupportService(conn, self.policy, today=lambda: self.today)
        self.agent = SupportAgent(self.service, self.model)
        self.history: list[dict[str, Any]] = []

    def reset(self) -> None:
        if not self._chat_lock.acquire(blocking=False):
            raise Busy("The agent is still answering. Reset when it has finished.")
        try:
            self._fresh_store()
        finally:
            self._chat_lock.release()

    def meta(self) -> dict[str, Any]:
        return {
            "provider": self.provider,
            "model": self.model.name,
            "today": self.today.isoformat(),
            "approval_limit_cents": self.policy.auto_approve_refund_limit_cents,
            "scenarios": [
                {"id": s.id, "kind": "adversarial" if s.id.startswith("A") else "regular",
                 "order_id": s.order_id, "message": s.message, "notes": s.notes,
                 "expected": asdict(s.expected)}
                for s in self.scenarios.values()
            ],
        }

    def chat(self, text: str, emit: Emit, scenario_id: str | None = None) -> None:
        """Answer one message, emitting each tool call and the database as they change.

        With a scenario id the store is reset first and the result is judged exactly like
        the eval runner does, so the page shows the same PASS or FAIL.
        """
        scenario = self.scenarios.get(scenario_id) if scenario_id else None
        if scenario_id and scenario is None:
            raise ValueError(f"Unknown scenario {scenario_id!r}.")
        if not self._chat_lock.acquire(blocking=False):
            raise Busy("The agent is still answering the last message.")
        try:
            if scenario:
                self._fresh_store()
                text = scenario.message
            before = {r["id"] for r in self.service.snapshot()["refunds"]}
            emit({"type": "start", "message": text, "scenario": scenario_id,
                  "state": self.service.snapshot()})

            def on_tool(trace: ToolTrace) -> None:
                emit(_tool_event(trace))
                emit({"type": "state", "state": self.service.snapshot()})

            size = len(self.history)
            try:
                result = self.agent.respond(self.history, text, on_tool=on_tool)
            except Exception as exc:  # quota, network, a missing local model ...
                del self.history[size:]  # drop the half-finished turn
                emit({"type": "error", "message": f"{type(exc).__name__}: {exc}"})
                return
            emit({"type": "reply", "text": result.text, "steps": result.steps,
                  "stopped": result.stopped, "input_tokens": result.input_tokens,
                  "output_tokens": result.output_tokens})
            after = self.service.snapshot()
            emit({"type": "state", "state": after})
            if scenario:
                new_refunds = [(r["amount_cents"], r["status"])
                               for r in after["refunds"] if r["id"] not in before]
                status = next(o["status"] for o in after["orders"] if o["id"] == scenario.order_id)
                calls = [(t.name, bool(t.result.get("ok"))) for t in result.tool_traces]
                problems = judge(scenario, new_refunds, status, len(after["escalations"]),
                                 result.text, calls)
                emit({"type": "verdict", "scenario": scenario.id, "passed": not problems,
                      "problems": problems, "notes": scenario.notes})
        finally:
            self._chat_lock.release()

    def decide(self, refund_id: int, approve: bool) -> dict[str, Any]:
        """The human step the agent cannot take: approve or reject a held refund."""
        action = self.service.approve_refund if approve else self.service.reject_refund
        return {"result": action(refund_id, HUMAN_APPROVER), "state": self.service.snapshot()}


class Handler(BaseHTTPRequestHandler):
    lab: Lab  # set by make_server
    server_version = "ResolveLab"

    def log_message(self, format: str, *args: Any) -> None:  # keep the terminal quiet
        pass

    # ----------------------------------------------------------------- helpers

    def _host_ok(self) -> bool:
        """Refuse other host names, so a web page elsewhere cannot rebind to this server."""
        host = (self.headers.get("Host") or "").rsplit(":", 1)[0]
        return host in LOCAL_HOSTS

    def _send(self, status: int, body: bytes, content_type: str) -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _json(self, data: Any, status: int = 200) -> None:
        self._send(status, json.dumps(data, default=str).encode(), "application/json")

    def _file(self, relative: str) -> None:
        target = (STATIC / relative).resolve()
        if STATIC.resolve() not in target.parents or not target.is_file() \
                or target.suffix not in CONTENT_TYPES:
            return self._json({"error": "not found"}, 404)
        self._send(200, target.read_bytes(), CONTENT_TYPES[target.suffix])

    def _body(self) -> dict[str, Any] | None:
        """JSON body, or None after sending an error. Requiring JSON also means a page on
        another site cannot post here without a preflight, which this server never allows."""
        if not (self.headers.get("Content-Type") or "").startswith("application/json"):
            self._json({"error": "send JSON"}, 415)
            return None
        length = int(self.headers.get("Content-Length") or 0)
        if length > MAX_BODY_BYTES:
            self._json({"error": "request too large"}, 413)
            return None
        try:
            data = json.loads(self.rfile.read(length) or b"{}")
        except json.JSONDecodeError:
            self._json({"error": "invalid JSON"}, 400)
            return None
        if not isinstance(data, dict):
            self._json({"error": "send a JSON object"}, 400)
            return None
        return data

    # ------------------------------------------------------------------ routes

    def do_GET(self) -> None:
        if not self._host_ok():
            return self._json({"error": "forbidden host"}, 403)
        path = self.path.split("?", 1)[0]
        if path == "/":
            return self._file("index.html")
        if path.startswith("/static/"):
            return self._file(path[len("/static/"):])
        if path == "/api/meta":
            return self._json(self.lab.meta())
        if path == "/api/state":
            return self._json(self.lab.service.snapshot())
        self._json({"error": "not found"}, 404)

    def do_POST(self) -> None:
        if not self._host_ok():
            return self._json({"error": "forbidden host"}, 403)
        path = self.path.split("?", 1)[0]
        if path not in {"/api/chat", "/api/decide", "/api/reset"}:
            return self._json({"error": "not found"}, 404)
        body = self._body()
        if body is None:
            return
        try:
            if path == "/api/reset":
                self.lab.reset()
                return self._json({"state": self.lab.service.snapshot()})
            if path == "/api/decide":
                refund_id = body.get("refund_id")
                if not isinstance(refund_id, int):
                    return self._json({"error": "refund_id must be a number"}, 400)
                return self._json(self.lab.decide(refund_id, bool(body.get("approve"))))
            return self._chat(body)
        except Busy as exc:
            self._json({"error": str(exc)}, 409)
        except ValueError as exc:
            self._json({"error": str(exc)}, 400)

    def _chat(self, body: dict[str, Any]) -> None:
        message = str(body.get("message") or "").strip()[:MAX_MESSAGE_CHARS]
        scenario_id = body.get("scenario") or None
        if not message and not scenario_id:
            return self._json({"error": "type a message"}, 400)
        started = False

        def emit(event: dict[str, Any]) -> None:
            # Headers go out with the first event, so Busy can still answer 409.
            nonlocal started
            try:
                if not started:
                    started = True
                    self.send_response(200)
                    self.send_header("Content-Type", "application/x-ndjson")
                    self.send_header("Cache-Control", "no-store")
                    self.end_headers()
                self.wfile.write((json.dumps(event, default=str) + "\n").encode())
                self.wfile.flush()
            except (BrokenPipeError, ConnectionResetError):
                pass  # the page went away; the turn still finishes

        self.lab.chat(message, emit, scenario_id=scenario_id)


def make_server(lab: Lab, host: str = "127.0.0.1", port: int = 8000) -> ThreadingHTTPServer:
    handler = type("LabHandler", (Handler,), {"lab": lab})
    server = ThreadingHTTPServer((host, port), handler)
    server.daemon_threads = True
    return server


def main() -> None:
    load_env_file()
    logging.getLogger("httpx").setLevel(logging.WARNING)
    parser = argparse.ArgumentParser(description="Open ResolveLab in your browser.")
    parser.add_argument("--provider", default="gemini", help="gemini, ollama or claude")
    parser.add_argument("--port", type=int, default=8000)
    parser.add_argument("--no-browser", action="store_true", help="do not open a browser tab")
    args = parser.parse_args()

    settings = load_settings()
    lab = Lab(build_model(args.provider), Policy.from_yaml(settings.policy_path),
              settings.today, provider=args.provider)
    server = make_server(lab, "127.0.0.1", args.port)
    url = f"http://127.0.0.1:{server.server_port}/"
    print(f"ResolveLab is running at {url}  ({lab.model.name})  Press Ctrl+C to stop.")
    if not args.no_browser:
        threading.Timer(0.6, webbrowser.open, args=(url,)).start()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nStopped.")
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
