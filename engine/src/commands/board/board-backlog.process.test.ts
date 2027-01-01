import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../../tooling/process-timeout.fixture.ts";
import { openPlans } from "../../host/plans.ts";
import { boardBacklog } from "./board-backlog.ts";
import { runBoard } from "./entry.ts";
import { check, NOW, plan, PLANS, row, type Spec } from "./host-harness.process.test.ts";

const orch = new URL("../../../../skills/agent-orchestration/scripts/orch.py", import.meta.url)
  .pathname;

// The ranking lines and filing proposal of `board` over ledger friction, against Python's.
const friction = (signature: string, ref: string, extra: object = {}) =>
  JSON.stringify({
    event: "friction",
    ts: "2026-03-04T01:00:00+00:00",
    repo: "widgets",
    signature,
    ref,
    ...extra,
  }) + "\n";
const unlinked = ["r1", "r2", "r3"].map((ref) => friction("gate:slow:check", ref)).join("");
const home = { "ledger.jsonl": unlinked };
const PROPOSAL = "file an issue for gate:slow:check";

const answers: Spec[] = [
  {
    name: "configured state prefixes",
    assets: "preferences: {board: {state_prefixes: {done: [shipped]}}}\n",
    plans: PLANS,
    home,
    python: PROPOSAL,
  },
  { name: "a proposal after the other actions", plans: PLANS, home, python: PROPOSAL },
  { name: "a proposal, full", plans: PLANS, home, args: ["--full"], python: PROPOSAL },
  { name: "a proposal as JSON", plans: PLANS, home, args: ["--json"], python: PROPOSAL },
  { name: "a proposal without a plans folder", home, python: PROPOSAL },
  { name: "a proposal as JSON without a plans folder", home, args: ["--json"], python: PROPOSAL },
  { name: "a proposal over an empty plans folder", plans: { "a.log.md": "x\n" }, home },
  {
    name: "a proposal that does not fit the action line",
    plans: PLANS,
    home: {
      "ledger.jsonl": ["r1", "r2", "r3"]
        .map((ref) => friction(`gate:${"slow".repeat(28)}:check`, ref))
        .join(""),
    },
    python: "file an issue for ",
  },
];

// Python reads `st_mtime` as a float and rounds it to the microsecond before it truncates.
const stamps: Spec[] = [
  "2026-03-04 00:00:00.999999800 UTC",
  "2026-03-04 00:00:00.999999400 UTC",
  "2026-03-03 23:59:59.999999900 UTC",
].flatMap((touched) =>
  [["--json"], ["--full"]].map((args) => ({
    name: `a plan written ${touched}, ${args.join()}`,
    plans: PLANS,
    home,
    args,
    touched,
  })),
);

// Before the epoch the whole second is below the instant and the nanoseconds are added to it.
const early: Spec[] = [
  "1969-12-31 23:59:59.999999500 UTC",
  "1969-12-31 23:59:58.000000500 UTC",
  "1969-12-31 23:59:58.999998500 UTC",
].flatMap((touched) =>
  [["--json"], ["--full"]].map((args) => ({
    name: `a plan written ${touched}, ${args.join()}`,
    plans: PLANS,
    args,
    touched,
    now: "1970-01-01T01:00:00+00:00",
  })),
);

const defers: Spec[] = [
  {
    name: "a repository Priority override",
    plans: PLANS,
    home: {
      ...home,
      "../work/.agents/orchestration.md": "# Policy\n\n- Priority: {enabled: true}\n",
    },
    defers: "repository policy overrides Priority options",
  },
];

void test("board ranks ledger friction as Python does", async (t) => {
  for (const spec of answers) await t.test(spec.name, () => check(spec));
});

void test("board dates a plan as Python does", async (t) => {
  for (const spec of [...stamps, ...early]) await t.test(spec.name, () => check(spec));
});

void test("board defers a ranking it does not model", async (t) => {
  for (const spec of defers) await t.test(spec.name, () => check(spec));
});

// The ranking reads the plans and the ledger again after the board has: a change between defers.
const ranked = (ref: string): string => plan([row("a1", "running", ref)]);
const opened = JSON.stringify({ event: "model-open", ts: "2026-03-04T01:00:00+00:00" }) + "\n";
const raced = [
  {
    name: "a plan edit",
    file: "plans/a.md",
    text: ranked("acme/widgets#13"),
    reason: "a plan changed while the board was read",
  },
  {
    name: "a model event",
    file: "ledger.jsonl",
    text: unlinked + opened,
    reason: "model events need Python",
  },
];

void test("board defers a change between its two reads", async (t) => {
  for (const { name, file, text, reason } of raced)
    await t.test(name, () => {
      const box = mkdtempSync(join(tmpdir(), "board-raced-"));
      try {
        const pdir = join(box, "plans");
        mkdirSync(pdir);
        writeFileSync(join(pdir, "a.md"), ranked("acme/widgets#12"));
        writeFileSync(join(box, "ledger.jsonl"), unlinked);
        const assetsPath = join(box, "assets.yaml");
        const vars = { PATH: process.env.PATH ?? "", HOME: box, LANG: "C.UTF-8" };
        const env = { cwd: box, assetsPath, home: box, env: vars };
        const rank = boardBacklog(env, undefined, {
          pdir,
          evidence: true,
          assetsSeen: "",
          full: false,
          saves: [],
        });
        const plans = openPlans(env, undefined, pdir, "board").plans ?? [];
        writeFileSync(join(box, file), text);
        assert.throws(() => rank(plans, "2026-03-04T05:06:07+00:00"), { message: reason });
      } finally {
        rmSync(box, { recursive: true, force: true });
      }
    });
});

void test("board leaves a plan it cannot stat to the plan reader", () => {
  const pdir = mkdtempSync(join(tmpdir(), "board-loop-"));
  try {
    symlinkSync("loop.md", join(pdir, "loop.md"));
    const env = { cwd: pdir, assetsPath: join(pdir, "assets.yaml"), home: pdir, env: {} };
    assert.doesNotThrow(() =>
      boardBacklog(env, undefined, {
        pdir,
        evidence: true,
        assetsSeen: "",
        full: false,
        saves: [],
      }),
    );
  } finally {
    rmSync(pdir, { recursive: true, force: true });
  }
});

void test("board keeps the backlog summary under the caller's cache folder", (t) => {
  const box = mkdtempSync(join(tmpdir(), "board-cache-"));
  const held = process.env.XDG_CACHE_HOME;
  t.after(() => {
    if (held === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = held;
    rmSync(box, { recursive: true, force: true });
  });
  const state = join(box, "home");
  const work = join(box, "work");
  mkdirSync(state);
  mkdirSync(work);
  const assetsPath = join(state, "assets.yaml");
  writeFileSync(assetsPath, "providers: []\n");
  writeFileSync(join(state, "ledger.jsonl.archive-0000000000000001"), unlinked);
  writeFileSync(join(state, "ledger.jsonl"), unlinked);
  const caller = join(box, "caller-cache");
  const other = join(box, "process-cache");
  process.env.XDG_CACHE_HOME = other;
  // Past the cache's racy-stat window, so the archive's lines may be saved.
  const later = Date.now() + 10_000;
  t.mock.method(Date, "now", () => later);
  const vars = {
    PATH: process.env.PATH ?? "",
    HOME: state,
    LANG: "C.UTF-8",
    XDG_CACHE_HOME: caller,
  };
  const actual = runBoard(["--now", NOW], { cwd: work, assetsPath, home: state, env: vars });
  assert.equal(actual.status, "handled", JSON.stringify(actual));
  const saved = (cache: string): string[] => {
    const dir = join(cache, "agent-orchestration", "ledger-summary");
    return existsSync(dir) ? readdirSync(dir) : [];
  };
  assert.equal(saved(caller).length, 1);
  assert.deepEqual(saved(other), []);
});

void test("a board that defers after reading the ledger saves no summary", (t) => {
  const box = mkdtempSync(join(tmpdir(), "board-defer-"));
  t.after(() => rmSync(box, { recursive: true, force: true }));
  const state = join(box, "home");
  const work = join(box, "work");
  mkdirSync(state);
  mkdirSync(work);
  const assetsPath = join(state, "assets.yaml");
  writeFileSync(assetsPath, "providers: []\n");
  const dated = friction("gate:slow:check", "r1", { ts: "20260304T010000Z" });
  writeFileSync(join(state, "ledger.jsonl.archive-0000000000000001"), dated);
  writeFileSync(join(state, "ledger.jsonl"), unlinked);
  const cache = join(box, "cache");
  const later = Date.now() + 10_000;
  t.mock.method(Date, "now", () => later);
  const vars = {
    PATH: process.env.PATH ?? "",
    HOME: state,
    LANG: "C.UTF-8",
    XDG_CACHE_HOME: cache,
  };
  const actual = runBoard(["--now", NOW], { cwd: work, assetsPath, home: state, env: vars });
  assert.equal(actual.status, "defer", JSON.stringify(actual));
  assert.equal(existsSync(cache), false);
});

// A stale cursor is refused after the ledger was read, where Python has already saved its cache.
void test("a board that refuses a stale cursor saves its cache, as Python does", (t) => {
  const box = mkdtempSync(join(tmpdir(), "board-cursor-"));
  t.after(() => rmSync(box, { recursive: true, force: true }));
  const state = join(box, "home");
  const work = join(box, "work");
  const pdir = join(state, "plans");
  mkdirSync(state);
  mkdirSync(work);
  mkdirSync(pdir);
  for (const [name, text] of Object.entries(PLANS)) writeFileSync(join(pdir, name), text);
  const assetsPath = join(state, "assets.yaml");
  writeFileSync(assetsPath, "providers: []\n");
  writeFileSync(join(state, "ledger.jsonl.archive-0000000000000001"), unlinked);
  writeFileSync(join(state, "ledger.jsonl"), unlinked);
  const cache = join(box, "cache");
  const later = Date.now() + 10_000;
  t.mock.method(Date, "now", () => later);
  const vars = {
    PATH: process.env.PATH ?? "",
    HOME: state,
    LANG: "C.UTF-8",
    XDG_CACHE_HOME: cache,
  };
  const args = ["--json", "--cursor", "p1-0000000000000000", "--now", NOW];
  const actual = runBoard(args, { cwd: work, assetsPath, home: state, env: vars });
  assert.equal(actual.status, "handled", JSON.stringify(actual));
  assert.equal(actual.exitCode, 1);
  assert.equal(readdirSync(join(cache, "agent-orchestration", "ledger-summary")).length, 1);
  const saved = join(state, "ledger.jsonl.backlog-cache.json");
  assert.equal(existsSync(saved), false);
  const python = spawnSync("python3", ["-I", orch, "board", ...args], {
    cwd: work,
    encoding: "utf8",
    env: {
      ...vars,
      AGENT_ORCHESTRATION_ASSETS: assetsPath,
      PYTHONDONTWRITEBYTECODE: "1",
      _AO_LAUNCHER_PID: String(process.pid),
    },
    timeout: PROCESS_HANG_TIMEOUT_MS,
  });
  assert.equal(python.status, 1, python.stderr);
  assert.equal(actual.stdout, python.stdout);
  assert.equal(existsSync(saved), true);
});
