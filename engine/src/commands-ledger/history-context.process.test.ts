import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { runLedgerCommand } from "./entry.ts";

// Differential parity for `history --context`: a handled case matches orch.py's stdout, stderr
// and exit code, a deferred case hands over to Python, and neither changes the files.
const root = new URL("../../../", import.meta.url).pathname;
const orch = join(root, "skills/agent-orchestration/scripts/orch.py");
const NOW = "2026-02-01T00:00:00+00:00";

type Files = Record<string, string>;
type Row = Record<string, unknown>;

const lines = (rows: Row[]): string => rows.map((row) => JSON.stringify(row) + "\n").join("");
const at = (minutes: number): string =>
  new Date(Date.UTC(2026, 0, 2) + minutes * 60_000).toISOString().replace(".000Z", "+00:00");
const observed = (value: number): Row => ({ value, provenance: "observed" });

/** A row as `usage --from claude` writes it, with the given overrides. */
const usage = (index: number, extra: Row = {}, fields: Row = {}): Row => ({
  event: "usage",
  run_key: `run-${index}`,
  source: "claude",
  role: "orchestrator",
  observed_at: at(index * 40),
  thread_key: `thread-${index % 3}`,
  model: "gemini-4-neon",
  service_tier: "standard",
  usage: {
    input_tokens: observed(1000 + index * 137),
    cached_input_tokens: observed(500 + index),
    cache_write_input_tokens: observed(index),
    output_tokens: observed(77 + index),
    context_input_tokens: observed((index * 190_001) % 1_200_000),
    context_window: { ...observed(1_000_000), source: "catalog" },
    usd: { provenance: "unknown" },
    ...fields,
  },
  ...extra,
});

/** A seeded generator, so a failing ledger can be rebuilt. */
function random(seed: number): (below: number) => number {
  let state = seed;
  return (below) => {
    state = (state * 48_271) % 2_147_483_647;
    return state % below;
  };
}

const EVENTS: Row[] = [
  { event: "review-round", result: "findings" },
  { event: "review-round", result: "clean" },
  { event: "escalate", cause: "rework" },
  { event: "complete", outcome: "stall" },
  { event: "complete", outcome: "ok" },
  { event: "friction", failure_class: "context-cap" },
  { event: "stalled-tick", classification: "stalled" },
  { event: "board-nudge", reason: "stale" },
  { event: "log" },
];

function generated(seed: number): string {
  const pick = random(seed);
  const maybe = (key: string, values: unknown[]): Row => {
    const value = values[pick(values.length)];
    return value === undefined ? {} : { [key]: value };
  };
  const scope = (): Row => ({
    ...maybe("thread_key", ["thread-0", "thread-1", "thread-2"]),
    ...maybe("ref", [undefined, "PR-1", "PR-2", "./x/PR-1", "  "]),
  });
  const turns = 3 + pick(60);
  const rows: Row[] = [];
  for (let index = 0; index < turns; index++) {
    const fields: Row = {
      context_input_tokens: {
        value: pick(1_300_000),
        provenance: pick(4) === 0 ? "estimated" : "observed",
      },
      ...(pick(9) === 0 ? { context_window: { provenance: "unknown" } } : {}),
    };
    rows.push(
      usage(
        index,
        {
          observed_at: at(pick(20_000)),
          ...scope(),
          ...maybe("repo", [undefined, "o/r", "o/s", "unknown"]),
          ...maybe("quality", [undefined, { rework: pick(2), stall: 1 }, { missed_notice: 0 }]),
        },
        fields,
      ),
    );
  }
  for (let index = pick(150); index > 0; index--)
    rows.push({
      ...EVENTS[pick(EVENTS.length)],
      ts: at(pick(20_000)),
      thread_key: `thread-${pick(3)}`,
      ...maybe("ref", [undefined, "PR-1", "PR-2"]),
      ...maybe("repo", [undefined, "o/r"]),
    });
  return lines(rows);
}

/** Six turns in each of two buckets, five rework positives in one: nothing is sparse. */
const busy = [
  ...Array.from({ length: 12 }, (_, i) =>
    usage(
      i,
      { thread_key: "t", quality: { rework: i < 5 ? 1 : 0, stall: 1, missed_notice: 1 } },
      { context_input_tokens: observed(i < 6 ? 1000 : 900_000) },
    ),
  ),
  ...EVENTS.map((event, i) => ({ ...event, ts: at(i * 40 + 5), thread_key: "t" })),
  ...EVENTS.map((event, i) => ({ ...event, ts: at(-5 - i), thread_key: "t" })),
];
/** An average that is an exact tie at six digits. */
const tie = [
  usage(0, {}, { context_input_tokens: observed(1_234_565) }),
  usage(1, {}, { context_input_tokens: observed(1_234_575) }),
];
const ledger = (rows: Row[]): Files => ({ "ledger.jsonl": lines(rows) });
const assets = (body: string, rows: Row[] = busy): Files => ({
  ...ledger(rows),
  "assets.yaml": body,
});

const context = ["--context", "--role", "orchestrator", "--now", NOW];
const handled: [string, string[], Files][] = [
  ["no rows", [], {}],
  ["no orchestrator rows", [], ledger([usage(0, { role: "reviewer" })])],
  ["busy", [], ledger(busy)],
  ["busy full", ["--full"], ledger(busy)],
  ["no quality events", ["--no-quality-events"], ledger(busy)],
  ["last", ["--last", "2"], ledger(busy)],
  ["ref", ["--ref", "PR-1"], ledger([usage(0, { ref: "./x/PR-1" }), usage(1, { ref: "PR-2" })])],
  ["ties", [], ledger(tie)],
  ["model-less rows", [], ledger([usage(0, { model: undefined }, { context_window: {} })])],
  ["catalog window", [], ledger([usage(0, {}, { context_window: { provenance: "unknown" } })])],
  [
    "local window",
    [],
    {
      ...ledger([usage(0, { model: "house-model" }, { context_window: {} })]),
      "catalog.local.yaml": "models:\n  - id: house-model\n    context_window: 5000\n",
    },
  ],
  ["hidden amounts", ["--hide-amounts"], ledger(busy)],
  [
    "archives",
    [],
    {
      "ledger.jsonl.archive-0000000000000001": lines(busy.slice(0, 15)),
      "ledger.jsonl": lines(busy.slice(15)),
    },
  ],
  [
    "empty plans with a thread-less event",
    [],
    {
      ...ledger([usage(0), { event: "escalate", cause: "rework", ts: at(1), ref: "a", repo: "r" }]),
    },
  ],
  ...Array.from({ length: 40 }, (_, seed): [string, string[], Files] => [
    `generated ${seed + 1}`,
    seed % 2 === 0 ? ["--full"] : [],
    { "ledger.jsonl": generated(seed + 1) },
  ]),
];

const refused: [string, string[]][] = [
  ["another role", ["--context", "--role", "reviewer"]],
  ["no role", ["--context"]],
  ["last zero", ["--context", "--role", "orchestrator", "--last", "0"]],
  ["since", ["--context", "--role", "orchestrator", "--since", NOW]],
  ["risk", ["--context", "--risk", "low"]],
];

const orphan = { event: "escalate", cause: "rework", ts: at(1), ref: "a", repo: "r" };
const deferred: [string, string[], Files][] = [
  ["fast tier", [], ledger([usage(0, { service_tier: "fast" })])],
  ["local quirks", [], { ...ledger(busy), "catalog.local.yaml": "quirks: {}\n" }],
  ["runtime evidence", [], ledger([usage(0), { event: "runtime-evidence" }])],
  ["plan owners", [], { ...ledger([usage(0), orphan]), "plans/p.md": "x" }],
  [
    "unknown window",
    [],
    ledger([usage(0, { model: "nobody" }, { context_window: { provenance: "unknown" } })]),
  ],
  ["recapture", [], ledger([usage(0, { thread_key: undefined })].concat(orphan))],
  ["custom signals", [], assets("preferences:\n  history:\n    quality_signals: {}\n")],
  ["custom window", [], assets("preferences:\n  history:\n    quality_window_minutes: 5\n")],
  ["split", [], { ...ledger(busy), "ledger.jsonl.usage.jsonl": "" }],
  ["torn line", [], { "ledger.jsonl": lines(busy) + '{"event":' }],
  ["huge counter", [], ledger([usage(0, {}, { context_input_tokens: observed(2 ** 60) })])],
  ["gates", ["--gates"], ledger(busy)],
  ["quality events", ["--quality-events"], ledger(busy)],
  ["quality events preference", [], assets("preferences:\n  history:\n    quality_events: true\n")],
  ["refresh rows", [], ledger([usage(0), usage(1, { refresh: true, refresh_from: "run-0" })])],
];

const snapshot = (dir: string): string[] =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .sort()
    .map((path) => `${path}: ${readFileSync(path, "base64")}`);

type Box = { home: string; work: string; env: Record<string, string>; assetsPath: string };

function inBox(files: Files, run: (box: Box) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "history-context-"));
  try {
    const home = join(dir, "home");
    const work = join(dir, "work");
    mkdirSync(home);
    mkdirSync(work);
    for (const [name, body] of Object.entries(files)) {
      mkdirSync(dirname(join(home, name)), { recursive: true });
      writeFileSync(join(home, name), body);
    }
    const assetsPath = join(home, "assets.yaml");
    const env = {
      PATH: process.env.PATH ?? "",
      HOME: home,
      AGENT_ORCHESTRATION_ASSETS: assetsPath,
      LANG: "C.UTF-8",
      PYTHONDONTWRITEBYTECODE: "1",
    };
    run({ home, work, env, assetsPath });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function same(args: string[], files: Files, code?: number): void {
  inBox(files, ({ home, work, env, assetsPath }) => {
    const before = snapshot(home);
    const actual = runLedgerCommand("history", args, { cwd: work, assetsPath, env });
    assert.equal(actual.status, "handled", JSON.stringify(actual));
    assert.deepEqual(snapshot(home), before);
    assert.deepEqual(readdirSync(work), []);
    const expected = spawnSync("python3", ["-I", orch, "history", ...args], {
      cwd: work,
      env,
      encoding: "utf8",
    });
    assert.deepEqual(
      [actual.exitCode, actual.stdout, actual.stderr],
      [expected.status, expected.stdout, expected.stderr],
    );
    if (code !== undefined) assert.equal(actual.exitCode, code);
  });
}

for (const [name, args, files] of handled)
  await test(`history --context answers: ${name}`, () => {
    same([...context, ...args], files, 0);
  });

for (const [name, args] of refused)
  await test(`history --context matches the refusal: ${name}`, () => {
    same(args, ledger(busy));
  });

for (const [name, args, files] of deferred)
  await test(`history --context defers: ${name}`, () => {
    inBox(files, ({ home, work, env, assetsPath }) => {
      const before = snapshot(home);
      const argv = [...context, ...args];
      const actual = runLedgerCommand("history", argv, { cwd: work, assetsPath, env });
      assert.equal(actual.status, "defer", JSON.stringify(actual));
      assert.deepEqual(snapshot(home), before);
    });
  });
