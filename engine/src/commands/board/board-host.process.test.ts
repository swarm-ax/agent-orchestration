import test from "node:test";

import { check, PLANS, plan, row, type Spec } from "./host-harness.process.test.ts";

const orch = new URL("../../../../skills/agent-orchestration/scripts/orch.py", import.meta.url)
  .pathname;
const ledger = (...rows: object[]): string => rows.map((r) => JSON.stringify(r) + "\n").join("");
const at = (event: string, extra: object = {}, ts = "2026-03-04T01:00:00+00:00") => ({
  event,
  ts,
  repo: "widgets",
  ...extra,
});
const select = (executed: string, ts?: string) =>
  at("select", { model: "m1", provider: "p", executed_model: executed, ref: "r1" }, ts);
const LAUNCHER = {
  AO_ENGINE: "ts",
  AO_ENGINE_DIR: "/opt/skill/engine",
  AO_PYTHON_CLI: orch,
  AO_BIN_CACHE_DIR: "/nonexistent",
  GIT_EDITOR: "true",
  _AO_LAUNCHER_PID: "1",
};

const rich = "preferences: {board: {state_prefixes: {done: [shipped], in-progress: [hacking]}}}\n";
const custom = {
  "c.md": plan([row("c1", "shipped"), row("c2", "hacking now"), row("c3", "running")]),
};

// More closable plans than the compact cap, so the last line is the truncation marker.
const closable = Object.fromEntries(
  Array.from({ length: 15 }, (_, i) => [
    `done-${String(i).padStart(2, "0")}.md`,
    plan(["| c1 | Item | done | #90 | no | | 2026-03-01 |"]),
  ]),
);
const answers: Spec[] = [
  { name: "truncated close due", plans: closable, python: "close due: … " },
  { name: "no plans folder" },
  { name: "no plans folder, full", args: ["--full"] },
  { name: "empty plans folder", plans: { "note.log.md": "x\n" } },
  { name: "plans", plans: PLANS },
  { name: "plans, full", plans: PLANS, args: ["--full"] },
  {
    name: "another plans folder",
    home: { "other/a.md": PLANS["alpha.md"] },
    args: ["--plans-dir", "HOME/other"],
  },
  { name: "configured state prefixes", assets: rich, plans: custom },
  { name: "configured state prefixes, full", assets: rich, plans: custom, args: ["--full"] },
  {
    name: "default board settings",
    assets:
      "preferences: {board: {stale_hours: 24, close_after_days: 2, reconcile: false, default_repo: null}}\n",
    plans: PLANS,
  },
  { name: "launcher variables", plans: PLANS, env: LAUNCHER },
  { name: "launcher variables without assets", assets: null, plans: PLANS, env: LAUNCHER },
  { name: "python engine pin", plans: PLANS, env: { AO_ENGINE: "python" } },
  {
    name: "future backlog events",
    plans: { "simple.md": plan([row("a1", "running")], "Owner thread: owner-1") },
    home: {
      "ledger.jsonl": ledger(
        at("friction", { issue: "acme/widgets#12" }, "2030-01-01T00:00:00Z"),
        at("failure", { issue: "acme/widgets#12" }, "2030-01-01T00:00:01Z"),
        at("complete", { outcome: "failed" }, "2030-01-01T00:00:02Z"),
      ),
    },
  },
  {
    name: "future backlog events with offsets and fractional seconds",
    plans: { "simple.md": plan([row("a1", "running")], "Owner thread: owner-1") },
    home: {
      "ledger.jsonl": ledger(
        at("friction", { issue: "acme/widgets#12" }, "2026-03-04T06:06:07.000001+01:00"),
        at("failure", { issue: "acme/widgets#12" }, "2026-03-04T00:06:08-05:00"),
        at("complete", { outcome: "failed" }, "2030-01-01T00:00:00+00:00"),
      ),
    },
  },
  {
    name: "ledger without friction",
    plans: PLANS,
    home: {
      "ledger.jsonl":
        ledger(
          select("m1-2026-01-01"),
          select("m1-2026-01-01"),
          at("complete", { outcome: "ok", ref: "r1" }),
          at("review-round", { ref: "acme/widgets#12", result: "clean" }),
          at("dispatch", { ref: "acme/widgets#12" }),
          at("usage", { note: "friction" }),
        ) + "not json friction\n",
    },
  },
  {
    name: "old model events",
    plans: PLANS,
    home: { "ledger.jsonl": ledger(at("model-open", { model: "m1" }, "2026-02-01T00:00:00Z")) },
  },
  {
    name: "old snapshot change",
    plans: PLANS,
    home: {
      "ledger.jsonl": ledger(
        select("m1-2026-01-01", "2026-01-01T00:00:00Z"),
        select("m1-2026-02-01", "2026-02-01T00:00:00Z"),
      ),
    },
  },
  {
    name: "another repository's worktree summary",
    plans: PLANS,
    git: true,
    home: { ".worktrees-abc.json": "{}\n" },
  },
  {
    name: "worktree summary with no advice",
    plans: PLANS,
    git: true,
    home: { SUMMARY: "{}" },
  },
  {
    name: "quiet conversation state",
    plans: {
      ...PLANS,
      ".conversations.tick.json": '{"alerts": [], "observed_at": "2026-03-04T00:00:00Z"}',
    },
  },
];

const two = ledger(
  at("friction", { issue: "acme/widgets#12", note: "a" }),
  at("friction", { issue: "acme/widgets#12", note: "b", ref: "r2" }),
);
const BACKLOG = "backlog ranking needs Python";
const EVENT = "model events need Python";
const adversarial: Spec[] = [
  {
    name: "current backlog event remains deferred",
    plans: PLANS,
    home: {
      "ledger.jsonl": ledger(at("friction", { issue: "acme/widgets#12" }, "2026-03-04T05:06:07Z")),
    },
    defers: BACKLOG,
  },
  {
    name: "offset local future at the current instant remains deferred",
    plans: PLANS,
    home: { "ledger.jsonl": ledger(at("friction", {}, "2026-03-04T06:06:07+01:00")) },
    defers: BACKLOG,
  },
  {
    name: "offset local future but past UTC remains deferred",
    plans: PLANS,
    home: { "ledger.jsonl": ledger(at("failure", {}, "2026-03-04T06:00:00+01:00")) },
    defers: BACKLOG,
  },
  {
    name: "ambiguous backlog event remains deferred",
    plans: PLANS,
    home: { "ledger.jsonl": ledger(at("friction", { issue: "acme/widgets#12" }, "not-a-date")) },
    defers: BACKLOG,
  },
  ...[["--json"], ["--json", "--exceptions"]].map((args): Spec => ({
    name: `future events with ${args.join(" ")} remain deferred`,
    args,
    plans: PLANS,
    home: { "ledger.jsonl": ledger(at("friction", {}, "2030-01-01T00:00:00Z")) },
    defers: "board JSON ledger advisories need Python",
  })),
  {
    name: "friction rows rank an issue",
    plans: PLANS,
    home: { "ledger.jsonl": two },
    defers: BACKLOG,
    python: "\nrecurring: ",
  },
  {
    name: "failure event",
    plans: PLANS,
    home: { "ledger.jsonl": ledger(at("failure", { ref: "r" })) },
    defers: BACKLOG,
  },
  {
    name: "failed completion",
    plans: PLANS,
    home: { "ledger.jsonl": ledger(at("complete", { outcome: "rework" })) },
    defers: BACKLOG,
  },
  {
    name: "failure class",
    plans: PLANS,
    home: { "ledger.jsonl": ledger(at("complete", { outcome: "ok", failure_class: "quota" })) },
    defers: BACKLOG,
  },
  {
    name: "escaped friction row",
    plans: PLANS,
    home: { "ledger.jsonl": '{"event": "fricti\\u006fn", "ts": "2026-03-04T01:00:00Z"}\n' },
    defers: BACKLOG,
  },
  {
    name: "row only Python parses",
    plans: PLANS,
    home: { "ledger.jsonl": '{"event": "complete", "outcome": "failed", "x": NaN}\n' },
    defers: "ledger row needs Python",
  },
  {
    name: "ledger that is not UTF-8",
    plans: PLANS,
    home: { "ledger.jsonl": '{"event": "select", "x": "\xff"}\n' },
    defers: "the ledger is not UTF-8",
  },
  {
    name: "rotated ledger",
    plans: PLANS,
    home: { "ledger.jsonl": "", "ledger.jsonl.rollup.json": "{}" },
    defers: "rotated ledger segments",
  },
  {
    name: "split ledger setting",
    assets: "preferences: {ledger: {layout: split}}\n",
    plans: PLANS,
    defers: "ledger.layout needs Python",
  },
  {
    name: "recent model event",
    plans: PLANS,
    home: { "ledger.jsonl": ledger(at("model-open", { model: "m1" })) },
    defers: EVENT,
    python: "\nmodels: open m1 ",
  },
  {
    name: "recent snapshot change",
    plans: PLANS,
    home: {
      "ledger.jsonl": ledger(
        select("m1-2026-01-01", "2026-02-01T00:00:00Z"),
        select("m1-2026-02-01"),
      ),
    },
    defers: EVENT,
    python: "\nmodels: snapshot m1 ",
  },
  {
    name: "forge cache",
    plans: PLANS,
    home: { ".forge-states.json": "{}" },
    defers: "forge cache needs Python",
  },
  {
    name: "stale worktree advisory",
    plans: PLANS,
    git: true,
    home: {
      SUMMARY: JSON.stringify({
        repo: "placeholder",
        at: 0,
        min_idle_hours: 24,
        count: 1,
        eligible: ["0123456789abcdef"],
      }),
    },
    python: "refresh worktree eligibility",
  },
  {
    name: "conversation state beside no plan",
    plans: { ".conversations.tick.json": "[]" },
    defers: "conversation recovery needs Python",
    python: "conversation state unreadable",
  },
  {
    name: "issue flow of a plan repository",
    plans: { "r.md": plan([row("r1", "pending")], "Repo: acme/widgets") },
    defers: "issue flow needs Python",
    python: "\nissue flow github.com/acme/widgets",
  },
  {
    name: "issue flow of the default repository",
    assets: "preferences: {board: {default_repo: acme/widgets}}\n",
    defers: "board.default_repo needs Python",
    python: "\nissue flow github.com/acme/widgets",
  },
  {
    name: "nudge offer",
    plans: { "n.md": plan([row("n1", "running")], "Owner thread: owner-1") },
    now: "2026-04-01T00:00:00+00:00",
    defers: "nudge offers need Python",
  },
  {
    name: "owner view",
    plans: PLANS,
    args: ["--mine", "owner-1"],
    defers: "backlog ranking needs Python",
  },
  { name: "nudge claim", plans: PLANS, args: ["--nudge"], defers: "nudge claims need Python" },
  {
    name: "owner view without plans",
    args: ["--mine", "owner-1"],
    python: "no plans folder",
  },
  {
    name: "stale hours",
    assets: "preferences: {board: {stale_hours: 1}}\n",
    plans: PLANS,
    defers: "board.stale_hours needs Python",
  },
  {
    name: "close age",
    assets: "preferences: {board: {close_after_days: 0}}\n",
    plans: PLANS,
    defers: "board.close_after_days needs Python",
  },
  {
    name: "reconcile",
    assets: "preferences: {board: {reconcile: true}}\n",
    plans: PLANS,
    defers: "board.reconcile needs Python",
  },
  {
    name: "another engine",
    plans: PLANS,
    env: { AO_ENGINE: "native" },
    defers: "steering variable",
  },
  {
    name: "relative engine folder",
    plans: PLANS,
    env: { AO_ENGINE_DIR: "engine" },
    defers: "steering variable",
  },
  {
    name: "relative Python CLI",
    plans: PLANS,
    env: { AO_PYTHON_CLI: "orch.py" },
    defers: "steering variable",
  },
  {
    name: "ledger cache switch",
    plans: PLANS,
    env: { AO_LEDGER_CACHE: "0" },
    defers: "steering variable",
  },
  {
    name: "git steering",
    plans: PLANS,
    env: { GIT_DIR: "/nonexistent" },
    defers: "steering variable",
  },
];

void test("board on a host with assets answers Python's report", async (t) => {
  for (const spec of answers) await t.test(spec.name, () => check(spec));
});

void test("board defers every section it does not port", async (t) => {
  for (const spec of adversarial) await t.test(spec.name, () => check(spec));
});
