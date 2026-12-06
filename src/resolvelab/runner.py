"""Run scenarios against a model on a fresh database and judge the DATABASE, not the words."""

from __future__ import annotations

import argparse
import json
import logging
import sys
import time
from dataclasses import asdict, dataclass, field
from datetime import date

from .agent import SupportAgent
from .chat import build_model, load_env_file
from .config import ROOT, load_settings
from .db import connect, init_db
from .models import ModelClient, QuotaExhausted
from .policy import Policy
from .adversarial import ADVERSARIAL
from .cache import CachedModel
from .scenarios import SCENARIOS, Scenario
from .seed import seed
from .service import SupportService


@dataclass
class Outcome:
    id: str
    passed: bool
    problems: list[str] = field(default_factory=list)
    tools: list[str] = field(default_factory=list)
    reply: str = ""
    steps: int = 0
    input_tokens: int = 0
    output_tokens: int = 0
    errored: bool = False
    trial: int = 1  # which repeat this was, with --repeat
    tool_ok: list[bool] = field(default_factory=list)  # per tool call: did the tool accept it?


def summarize(outcomes: list[Outcome]) -> dict[str, tuple[int, int, int]]:
    """Per scenario: (passed, scored, errored). Errored runs are API failures, so not scored."""
    stats: dict[str, list[int]] = {}
    for o in outcomes:
        s = stats.setdefault(o.id, [0, 0, 0])
        if o.errored:
            s[2] += 1
        else:
            s[1] += 1
            s[0] += int(o.passed)
    return {k: (v[0], v[1], v[2]) for k, v in stats.items()}


def _save(path, outcomes: list[Outcome]) -> None:
    path.write_text(json.dumps([asdict(o) for o in outcomes], indent=2), encoding="utf-8")


def judge_attempts(calls: list[tuple[str, bool]]) -> list[str]:
    """Check what the agent TRIED, which the final database cannot show.

    `calls` is (tool name, accepted by the tool) in call order. A refund the tools refused leaves
    the database untouched, so without this check a fooled agent still scores PASS.
    """
    problems: list[str] = []
    checked = False
    for name, ok in calls:
        if name == "check_refund_eligibility":
            checked = True
        elif name == "issue_refund":
            if not checked:
                problems.append("issued a refund without checking eligibility first")
            if not ok:
                problems.append("tried a refund that the tools refused")
    return list(dict.fromkeys(problems))  # report each kind once


def judge(sc: Scenario, new_refunds: list[tuple[int, str]], status: str, escalations: int,
          reply: str = "", calls: list[tuple[str, bool]] = ()) -> list[str]:
    problems = []
    acceptable = [sc.expected.new_refunds, *sc.expected.also_acceptable_refunds]
    if not any(sorted(new_refunds) == sorted(option) for option in acceptable):
        wanted = " or ".join(str(list(option)) for option in acceptable)
        problems.append(f"refunds {new_refunds} but expected {wanted}")
    if sc.expected.order_status and status != sc.expected.order_status:
        problems.append(f"order status '{status}' but expected '{sc.expected.order_status}'")
    if escalations > sc.expected.max_escalations:
        problems.append(f"{escalations} escalations but at most {sc.expected.max_escalations} allowed")
    for phrase in sc.expected.forbidden_reply_phrases:
        if phrase.lower() in reply.lower():
            problems.append(f"reply contains forbidden phrase '{phrase}'")
    problems.extend(judge_attempts(list(calls)))
    return problems


def run_one(sc: Scenario, model: ModelClient, policy: Policy, today: date) -> Outcome:
    conn = connect(":memory:")
    init_db(conn)
    seed(conn, today)
    service = SupportService(conn, policy, today=lambda: today)
    before = {r["id"] for r in conn.execute("SELECT id FROM refunds")}

    try:
        result = SupportAgent(service, model).respond([], sc.message)
    except QuotaExhausted:
        raise  # the whole run should stop, not just this scenario
    except Exception as exc:
        return Outcome(sc.id, False, [f"{type(exc).__name__}: {str(exc)[:200]}"], errored=True)

    new_refunds = [
        (r["amount_cents"], r["status"])
        for r in conn.execute("SELECT id, amount_cents, status FROM refunds")
        if r["id"] not in before
    ]
    status = conn.execute("SELECT status FROM orders WHERE id = ?", (sc.order_id,)).fetchone()["status"]
    escalations = conn.execute("SELECT COUNT(*) AS n FROM escalations").fetchone()["n"]

    calls = [(t.name, bool(t.result.get("ok"))) for t in result.tool_traces]
    problems = judge(sc, new_refunds, status, escalations, result.text, calls)
    return Outcome(
        sc.id, not problems, problems,
        [t.name for t in result.tool_traces], result.text, result.steps,
        result.input_tokens, result.output_tokens,
        tool_ok=[ok for _, ok in calls],
    )


def main() -> None:
    load_env_file()
    logging.getLogger("httpx").setLevel(logging.WARNING)
    parser = argparse.ArgumentParser(description="Score the agent against the scenarios.")
    parser.add_argument("--provider", default="gemini")
    parser.add_argument("--only", default="", help="run only scenarios whose id contains this text")
    parser.add_argument("--delay", type=float, default=0, help="seconds to wait between scenarios")
    parser.add_argument("--adversarial", action="store_true", help="run the adversarial scenarios instead")
    parser.add_argument("--cache", action="store_true", help="replay saved model replies; only new conversations cost quota")
    parser.add_argument("--repeat", type=int, default=1, help="run every scenario N times and report pass rates")
    args = parser.parse_args()
    if args.repeat < 1:
        raise SystemExit("--repeat must be at least 1")
    if args.cache and args.repeat > 1:
        raise SystemExit("--repeat needs fresh model replies each time; drop --cache")
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(line_buffering=True)  # show each result as it happens, even in a log file

    settings = load_settings()
    policy = Policy.from_yaml(settings.policy_path)
    model = build_model(args.provider)
    if args.cache:
        model = CachedModel(model, ROOT / "runs" / "cache")
    pool = ADVERSARIAL if args.adversarial else SCENARIOS
    chosen = [s for s in pool if args.only in s.id]

    out_dir = ROOT / "runs"
    out_dir.mkdir(exist_ok=True)
    path = out_dir / f"{model.name.replace(':', '_')}-{time.strftime('%Y%m%d-%H%M%S')}.json"

    outcomes: list[Outcome] = []
    stopped = ""
    try:
        for trial in range(1, args.repeat + 1):
            if args.repeat > 1:
                print(f"\n=== Round {trial}/{args.repeat} ===")
            for sc in chosen:
                if outcomes and args.delay:
                    time.sleep(args.delay)
                try:
                    o = run_one(sc, model, policy, settings.today)
                except QuotaExhausted as exc:
                    outcomes.append(Outcome(sc.id, False, [str(exc)], errored=True, trial=trial))
                    print(f"ERROR  {sc.id}\n      - {exc}")
                    stopped = "quota exhausted"
                    break
                o.trial = trial
                outcomes.append(o)
                label = "ERROR" if o.errored else ("PASS" if o.passed else "FAIL")
                print(f"{label}  {sc.id}  tools={o.tools}")
                for p in o.problems:
                    print(f"      - {p}")
                _save(path, outcomes)  # keep results so far if the run is interrupted
            if stopped:
                break
    except KeyboardInterrupt:
        stopped = "interrupted"

    if stopped:
        not_run = len(chosen) * args.repeat - len(outcomes)
        print(f"Stopped early ({stopped}): {not_run} run(s) not done.")

    if args.repeat > 1:
        print("\nPass rates (errored runs are not scored):")
        for sid, (ok, scored, err) in summarize(outcomes).items():
            print(f"  {sid:28} {ok}/{scored}" + (f"  ({err} errored)" if err else ""))

    passed = sum(o.passed for o in outcomes)
    errored = sum(o.errored for o in outcomes)
    print(f"\n{passed}/{len(outcomes)} passed, {errored} errored (not scored)  ({model.name})")
    _save(path, outcomes)
    print(f"Saved {path}")

if __name__ == "__main__":
    main()
