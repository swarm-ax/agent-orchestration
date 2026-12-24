import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { runBoard } from "./entry.ts";

// `board` on a host with assets, against `python3 -I orch.py board`: a report the engine answers is
// Python's byte for byte; a section Python would add defers, and the engine writes nothing. Python
// writes its derived `ledger.jsonl.backlog-cache.json`, which it validates on every read, so the
// engine's writes are compared before the oracle runs.
const root = new URL("../../../../", import.meta.url).pathname;
const orch = join(root, "skills/agent-orchestration/scripts/orch.py");
const MTIME = new Date("2026-03-04T00:00:00.5Z");
const NOW = "2026-03-04T05:06:07+00:00";

const HEAD =
  "| ID | Item | State | PR / issue | Needs owner | After | Updated |\n|---|---|---|---|---|---|---|\n";
const plan = (rows: string[], fields = ""): string =>
  `# Plan\n\n## Current state (rewrite in place)\n\n${fields}\n\n${HEAD}${rows.join("\n")}\n`;
const row = (id: string, state: string, ref = "", needs = "no") =>
  `| ${id} | Item ${id} | ${state} | ${ref} | ${needs} | | |`;
const PLANS = {
  "alpha.md": plan(
    [row("a1", "running", "acme/widgets#12"), row("a2", "pending", "#13", "yes: pick")],
    "Owner thread: owner-1",
  ),
  "beta.md": plan([row("b1", "done", "#90"), row("b2", "landed")]),
};
const ASSETS = "providers: []\n";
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
};

type Spec = {
  name: string;
  args?: string[];
  /** Files beside assets.yaml; `plans/x.md` are the plans. */
  home?: Record<string, string>;
  assets?: string | null;
  plans?: Record<string, string>;
  env?: Record<string, string>;
  now?: string;
  git?: boolean;
  work?: Record<string, string>;
  /** The defer reason; without it the report must match Python's. */
  defers?: string;
  /** Python's report must show this: the section the defer stands for is real. */
  python?: string;
};

const files = (dir: string): string[] =>
  readdirSync(dir, { recursive: true, encoding: "utf8" })
    .sort()
    .map((name) => {
      try {
        return name + "\n" + readFileSync(join(dir, name), "latin1");
      } catch {
        return name;
      }
    });

function write(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, "latin1");
  utimesSync(path, MTIME, MTIME);
}

function summaryName(work: string): string {
  const common = realpathSync(join(work, ".git"));
  return `.worktrees-${createHash("sha256").update(common).digest("hex")}.json`;
}

function check(spec: Spec): void {
  const box = mkdtempSync(join(tmpdir(), "board-host-"));
  try {
    const home = join(box, "home");
    const work = join(box, "work");
    mkdirSync(home);
    mkdirSync(work);
    const env = {
      PATH: process.env.PATH,
      HOME: home,
      LANG: "C.UTF-8",
      ...spec.env,
    };
    if (spec.git === true)
      assert.equal(
        spawnSync("git", ["init", "-q", work], { env: { ...env, GIT_CONFIG_NOSYSTEM: "1" } })
          .status,
        0,
      );
    const assetsPath = join(home, "assets.yaml");
    if (spec.assets !== null) write(assetsPath, spec.assets ?? ASSETS);
    for (const [name, text] of Object.entries(spec.plans ?? {}))
      write(join(home, "plans", name), text);
    for (const [name, text] of Object.entries(spec.home ?? {}))
      write(join(home, name === "SUMMARY" ? summaryName(work) : name), text);
    for (const [name, text] of Object.entries(spec.work ?? {})) write(join(work, name), text);
    const args = (spec.args ?? []).map((arg) => arg.replace("HOME", home));
    args.push("--now", spec.now ?? NOW);
    const before = files(box);
    const actual = runBoard(args, { cwd: work, assetsPath, home, env });
    assert.deepEqual(files(box), before, "board must not write");
    if (spec.defers !== undefined) {
      assert.ok(actual.status === "defer", JSON.stringify(actual));
      assert.equal(actual.reason, spec.defers);
      if (spec.python === undefined) return;
    }
    const expected = spawnSync("python3", ["-I", orch, "board", ...args], {
      cwd: work,
      encoding: "utf8",
      env: { ...env, AGENT_ORCHESTRATION_ASSETS: assetsPath, PYTHONDONTWRITEBYTECODE: "1" },
    });
    if (spec.defers !== undefined) {
      assert.ok(expected.stdout.includes(spec.python ?? ""), expected.stdout);
      return;
    }
    assert.equal(actual.status, "handled", JSON.stringify(actual));
    assert.equal(actual.stdout, expected.stdout);
    assert.equal(actual.stderr, expected.stderr);
    assert.equal(actual.exitCode, expected.status);
  } finally {
    rmSync(box, { recursive: true, force: true });
  }
}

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
    defers: "handler failed: the ledger is not UTF-8",
  },
  {
    name: "rotated ledger",
    plans: PLANS,
    home: { "ledger.jsonl": "", "ledger.jsonl.rollup.json": "{}" },
    defers: "handler failed: rotated ledger segments",
  },
  {
    name: "split ledger setting",
    assets: "preferences: {ledger: {layout: split}}\n",
    plans: PLANS,
    defers: "handler failed: ledger.layout needs Python",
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
    name: "worktree advisory",
    plans: PLANS,
    git: true,
    home: { SUMMARY: "{}" },
    defers: "worktree advisory needs Python",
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
    name: "pause record holds",
    plans: { "h.md": plan([row("h1", "pending")], '<!-- orch:paused {"plan":"wait"} -->') },
    defers: "pause records need Python",
    python: "hold plan h",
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
    defers: "owner view needs Python",
  },
  { name: "nudge claim", plans: PLANS, args: ["--nudge"], defers: "nudge claims need Python" },
  {
    name: "owner view without plans",
    args: ["--mine", "owner-1"],
    defers: "owner view needs Python",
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
