import test from "node:test";

import { check, plan, PLANS, row, type Spec } from "./host-harness.process.test.ts";
import { runPair, type Spec as OwnerSpec } from "./owner-harness.process.test.ts";

const ledger = (...rows: object[]): string => rows.map((r) => JSON.stringify(r) + "\n").join("");
const at = (event: string, extra: object = {}, ts = "2026-03-04T01:00:00+00:00") => ({
  event,
  ts,
  repo: "widgets",
  ...extra,
});
const longSig = ["comp", "part".repeat(40), "step".repeat(40)].join(":");

const twoSignals = ledger(
  at("friction", { signature: "alpha:beta:gamma", ref: "r1" }),
  at("friction", { signature: "alpha:beta:gamma", ref: "r2" }),
);
const longSignals = ledger(
  at("friction", { signature: longSig, ref: "r1" }),
  at("friction", { signature: longSig, ref: "r2" }),
);
const twoIssues = ledger(
  at("friction", { issue: "acme/widgets#12", note: "a", ref: "r1" }),
  at("friction", { issue: "acme/widgets#12", note: "b", ref: "r2" }),
);

const repoPlan = (name: string, rows: string[], fields = "") =>
  plan(rows, `Repo: ${name}\n${fields}`);

const answers: Spec[] = [
  {
    name: "recurring issue friction lines",
    plans: PLANS,
    home: { "ledger.jsonl": twoIssues },
    python: "\nrecurring: https://github.com/acme/widgets/issues/12",
  },
  {
    name: "recurring signature and filing proposal",
    plans: PLANS,
    home: { "ledger.jsonl": twoSignals },
    python: "file an issue for alpha:beta:gamma",
  },
  {
    name: "long recurring signature, full",
    args: ["--full"],
    plans: PLANS,
    home: { "ledger.jsonl": longSignals },
    python: `recurring: ${longSig} |`,
  },
  {
    name: "long recurring signature, compact",
    plans: PLANS,
    home: { "ledger.jsonl": longSignals },
    python: "…",
  },
  {
    name: "issue flow precedes ranking lines",
    plans: { "r.md": repoPlan("acme/widgets", [row("r1", "pending", "#7")]) },
    home: { "ledger.jsonl": twoSignals },
    python: "issue flow github.com/acme/widgets",
  },
  {
    name: "no plans folder still shows recurring friction and proposal",
    home: { "ledger.jsonl": twoSignals },
    python: "file an issue for alpha:beta:gamma",
  },
  {
    name: "empty plans folder still shows recurring friction and proposal",
    plans: { "note.log.md": "x\n" },
    home: { "ledger.jsonl": twoSignals },
    python: "recurring: alpha:beta:gamma",
  },
  {
    name: "json with recurring friction and proposal",
    args: ["--json"],
    plans: PLANS,
    home: { "ledger.jsonl": twoSignals },
    python: '"backlog":["recurring: alpha:beta:gamma',
  },
  {
    name: "json exceptions with recurring friction and proposal",
    args: ["--json", "--exceptions"],
    plans: PLANS,
    home: { "ledger.jsonl": twoSignals },
    python: '"backlog":["recurring: alpha:beta:gamma',
  },
  {
    name: "json ignores recent model event",
    args: ["--json"],
    plans: PLANS,
    home: { "ledger.jsonl": ledger(at("model-open", { model: "m1" })) },
  },
  {
    name: "failure and failed completion events",
    plans: PLANS,
    home: {
      "ledger.jsonl": ledger(
        at("failure", { ref: "r1" }),
        at("complete", { outcome: "rework", ref: "r2" }),
        at("complete", { outcome: "ok", failure_class: "quota", ref: "r3" }),
      ),
    },
  },
  {
    name: "escaped friction event",
    plans: PLANS,
    home: { "ledger.jsonl": '{"event": "fricti\\u006fn", "ts": "2026-03-04T01:00:00Z"}\n' },
  },
  {
    name: "offset local future but past UTC",
    plans: PLANS,
    home: { "ledger.jsonl": ledger(at("failure", {}, "2026-03-04T06:00:00+01:00")) },
  },
  {
    name: "unparseable friction timestamp",
    plans: PLANS,
    home: {
      "ledger.jsonl": ledger(at("friction", { issue: "acme/widgets#12" }, "not-a-date")),
    },
  },
];

const owner: OwnerSpec[] = [
  {
    name: "mine ranks qualified ref and emits dispatch action",
    args: ["--mine", "owner-1"],
    plans: {
      "q.md": plan(
        [
          row("q1", "pending", "acme/widgets#12"),
          row("q2", "pending", "acme/widgets#13", "yes: pick?"),
        ],
        "Owner thread: owner-1",
      ),
    },
    home: { "ledger.jsonl": twoIssues },
    stdoutIncludes: "backlog: action: dispatch #12 next",
  },
  {
    name: "mine ranks bare ref under repo header",
    args: ["--mine", "owner-1"],
    plans: {
      "r.md": repoPlan(
        "acme/widgets",
        [row("r1", "pending", "#7"), row("r2", "pending", "#8", "yes: pick?")],
        "Owner thread: owner-1",
      ),
    },
    stdoutIncludes: "backlog: #8: 1 owner interruption(s)",
  },
  {
    name: "mine paused item with blocker ref is ranked as Python does",
    args: ["--mine", "owner-1"],
    plans: {
      "p.md": repoPlan(
        "acme/widgets",
        [row("p1", "pending", "#1"), row("p2", "pending", "#2")],
        'Owner thread: owner-1\n<!-- orch:paused {"item p1": "blocked on #2"} -->',
      ),
    },
    stdoutIncludes: "backlog: action: dispatch #2 next",
  },
  {
    name: "mine with recurring friction and filing proposal",
    args: ["--mine", "owner-1"],
    plans: {
      "q.md": plan([row("q1", "pending", "acme/widgets#12")], "Owner thread: owner-1"),
    },
    home: { "ledger.jsonl": twoSignals },
    stdoutIncludes: "file an issue for alpha:beta:gamma",
  },
];

const defers: Spec[] = [
  {
    name: "reconcile flag defers",
    args: ["--reconcile"],
    plans: PLANS,
    defers: "flag needs argparse",
  },
  {
    name: "publish flag defers before writing",
    args: ["--publish", "board.md"],
    plans: PLANS,
    home: { "ledger.jsonl": twoSignals },
    defers: "board publish writes a file",
  },
  {
    name: "priority policy override defers even without mine",
    plans: PLANS,
    work: { "AGENTS.md": '## Orchestration\n- Priority: {"enabled": false}\n' },
    defers: "repository policy overrides Priority options",
  },
  {
    name: "mine defers on recent model event without writing",
    args: ["--mine", "owner-1"],
    plans: { "q.md": plan([row("q1", "pending", "acme/widgets#12")], "Owner thread: owner-1") },
    home: { "ledger.jsonl": ledger(at("model-open", { model: "m1" })) },
    defers: "model events need Python",
  },
  {
    name: "pause record with non-ASCII URL host defers",
    args: ["--mine", "owner-1"],
    plans: {
      "p.md": repoPlan(
        "acme/widgets",
        [row("p1", "pending", "#1")],
        Buffer.from(
          'Owner thread: owner-1\n<!-- orch:paused {"ref https://müller.test/a": "hold"} -->',
        ).toString("latin1"),
      ),
    },
    defers: "plan pause URL needs Python",
  },
];

void test("board wires backlog ranking with Python parity", async (t) => {
  for (const spec of answers) await t.test(spec.name, () => check(spec));
});

void test("board --mine wires backlog ranking with Python parity", async (t) => {
  for (const spec of owner) await t.test(spec.name, () => runPair(spec));
});

void test("board keeps deferring unported paths around backlog ranking", async (t) => {
  for (const spec of defers) await t.test(spec.name, () => check(spec));
});
