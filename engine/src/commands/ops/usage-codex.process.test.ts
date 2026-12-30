import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import {
  CFG,
  ENABLED,
  LEDGER,
  NOW,
  climbAll,
  compare,
  deferAll,
  flow,
  port,
  python,
  recorded,
  sandbox,
  snapshot,
  type Files,
  type Scenario,
} from "./usage-harness.process.test.ts";

// `usage --from codex` in bulk.
const count = (input: number, output = 7, more: object = {}): object => ({
  input_tokens: input,
  output_tokens: output,
  cached_input_tokens: 4,
  cache_write_input_tokens: 2,
  ...more,
});
const row = (type: string, payload: object, timestamp = "2026-12-20T09:00:00Z"): string =>
  JSON.stringify({ timestamp, type, payload }) + "\n";
const event = (type: string, more: object = {}, timestamp?: string): string =>
  row("event_msg", { type, ...more }, timestamp);
const meta = (source: unknown = "cli"): string =>
  row("session_meta", { id: "sess-1", cwd: "/x", source });
const started = (id: unknown, more: object = {}, at?: string): string =>
  event("task_started", { turn_id: id, ...more }, at);
const model = (id: string, name = "gpt-6-2-sol"): string =>
  row("turn_context", { turn_id: id, model: name });
const tokens = (total: object | undefined, last = total, more: object = {}): string =>
  event("token_count", {
    info: { total_token_usage: total, last_token_usage: last, ...more },
  });
const done = (id: unknown, more: object = {}, at = "2026-12-20T09:00:03.500Z"): string =>
  event("task_complete", { turn_id: id, ...more }, at);
const turn = (id: string, total = count(10), more: object = {}): string =>
  started(id) + model(id) + tokens(total) + done(id, more);
const ROLLOUT = "work/in/2026/rollout-a.jsonl";
const rollout = (...lines: string[]): Files => ({ [ROLLOUT]: meta() + lines.join("") });
const CODEX = ["--from", "codex", "--sessions", "in", ...NOW];

const codex: Scenario[] = [
  {
    name: "valid since on empty Codex directory",
    args: ["--sessions", ".", "--since", "2026-01-01T00:00:00Z"],
  },
  {
    name: "Codex since uses terminal time and counts missing timestamps",
    files: rollout(
      turn("equal"),
      started("early") + done("early", {}, "2026-12-20T09:00:03.499999Z"),
      started("missing") + done("missing").replace('"2026-12-20T09:00:03.500Z"', "null"),
    ),
    args: ["--sessions", "in", "--since", "2026-12-20T09:00:03.5Z"],
    runs: 2,
  },
  {
    name: "Codex CRLF ledger and sessions",
    files: {
      ...rollout(turn("t1").replaceAll("\n", "\r\n")),
      [LEDGER]: recorded(2).replaceAll("\n", "\r\n"),
    },
    runs: 2,
  },
  {
    name: "encoded turns and invalid escapes",
    files: rollout(turn("a%41"), turn("aA"), turn("%20"), turn("%25252541")),
    runs: 2,
  },
  { name: "one codex turn, captured twice", files: rollout(turn("t1")), runs: 2 },
  ...["T3CODE_THREAD_ID", "CODEX_THREAD_ID", "AGENT_ORCHESTRATION_HARNESS"].map((name) => ({
    name: `capture with ${name}`,
    files: rollout(
      event("thread_settings_applied", { thread_settings: { service_tier: "fast" } }) + turn("t1"),
    ),
    env: { [name]: name === "AGENT_ORCHESTRATION_HARNESS" ? "t3" : "thread-1" },
  })),
  { name: "an empty codex sessions folder", files: { "work/in/notes.txt": "x" } },
  {
    name: "codex file names, order and linked files",
    files: {
      ...rollout(turn("t1")),
      "work/in/other.jsonl": "not a rollout",
      "work/in/rollout-z.jsonl": meta() + turn("t2") + turn("t1", count(99)),
      "elsewhere/x.jsonl": meta() + turn("t3"),
    },
    links: { "work/in/rollout-link.jsonl": "../../elsewhere/x.jsonl" },
  },
  {
    name: "codex cumulative counts, repeats, resets, windows and resumed turns",
    files: rollout(
      started("t1", { model_context_window: 1000 }),
      model("t1", "vendor/model"),
      tokens(count(10, 2), count(10, 2)),
      tokens(count(10, 2), count(10, 2)),
      tokens(count(30, 5), count(20, 3), { model_context_window: 2000 }),
      tokens(count(8, 1), count(8, 1)),
      done("t1", { duration_ms: 12 }),
      started("t2"),
      model("t2", "gpt-6.3-astra"),
      tokens(count(15, 4), count(7, 3)),
      done("t2"),
      started("t3"),
      tokens(count(12, 4), count(99, 99)),
      tokens(undefined, count(1)),
      done("t3", { duration_ms: -1 }, "2026-12-20T08:59:59Z"),
      started("t4", {}, undefined),
      model("t4", "not-in-the-catalog ñ"),
      event("token_count", { info: {} }),
      done("t4", {}, "2026-12-20T10:00:00.000001+01:00"),
    ),
  },
  {
    name: "codex tiers, sidechains, aborted, open and invalid turns",
    files: {
      [ROLLOUT]:
        meta({ subagent: { depth: 1 } }) +
        event("thread_settings_applied", { thread_settings: { service_tier: " fast " } }) +
        started("t1") +
        event("thread_settings_applied", { thread_settings: { service_tier: "flex" } }) +
        event("turn_aborted", { turn_id: "t1" }) +
        turn("t2") +
        turn("has space") +
        started("") +
        done("") +
        started("open") +
        done("another") +
        row("compacted", { note: "héllo ✓" }),
    },
  },
  {
    name: "a cumulative count repeated in the next codex turn",
    files: rollout(
      turn("t1", count(10, 7)),
      started("t2"),
      model("t2"),
      tokens(count(10, 7)),
      tokens(count(15, 10), count(5, 3)),
      done("t2"),
    ),
  },
  {
    name: "duplicate and out-of-order codex events",
    files: rollout(done("t1"), turn("t1"), done("t1"), model("t1"), turn("t1", count(50))),
  },
  {
    name: "an existing ledger under a codex capture",
    files: { ...rollout(turn("t1")), [LEDGER]: recorded(3) },
  },
  {
    name: "a codex integer context_window from the local catalog",
    files: {
      ...rollout(turn("t1")),
      [`${CFG}catalog.local.yaml`]: "models:\n  - id: gpt-6-2-sol\n    context_window: 1234\n",
    },
  },
  {
    name: "a priced model with partial usage_usd_per_million leaves usd unknown",
    files: {
      ...rollout(turn("t1")),
      [`${CFG}catalog.local.yaml`]:
        "models: [{id: gpt-6-2-sol, usage_usd_per_million: {output_tokens: 2}}]\n",
    },
  },
  {
    name: "a priced model with valid usage_usd_per_million estimates usd",
    files: {
      ...rollout(turn("t1", count(1_000_000, 500_000))),
      [`${CFG}catalog.local.yaml`]:
        "models: [{id: gpt-6-2-sol, usage_usd_per_million: {uncached_input_tokens: 3, cached_input_tokens: 0.5, output_tokens: 15}}]\n",
    },
  },
  {
    name: "a priced model with cache_write_input_tokens pricing",
    files: {
      ...rollout(
        turn(
          "t1",
          count(1_000_000, 200_000, {
            cached_input_tokens: 400_000,
            cache_write_input_tokens: 100_000,
          }),
        ),
      ),
      [`${CFG}catalog.local.yaml`]:
        "models: [{id: gpt-6-2-sol, usage_usd_per_million: {uncached_input_tokens: 2, cached_input_tokens: 0.25, output_tokens: 10, cache_write_input_tokens: 3.5}}]\n",
    },
  },
  {
    name: "a priced model missing input_tokens leaves usd unknown",
    files: {
      ...rollout(
        turn("t1", {
          output_tokens: 500,
          cached_input_tokens: 100,
          cache_write_input_tokens: 0,
        }),
      ),
      [`${CFG}catalog.local.yaml`]:
        "models: [{id: gpt-6-2-sol, usage_usd_per_million: {uncached_input_tokens: 3, cached_input_tokens: 0.5, output_tokens: 15}}]\n",
    },
  },
  {
    name: "a priced model with integer usd formats as 3.0",
    files: {
      ...rollout(
        turn("t1", count(1_000_000, 0, { cached_input_tokens: 0, cache_write_input_tokens: 0 })),
      ),
      [`${CFG}catalog.local.yaml`]:
        "models: [{id: gpt-6-2-sol, usage_usd_per_million: {uncached_input_tokens: 3, cached_input_tokens: 0, output_tokens: 0}}]\n",
    },
  },
  {
    name: "a priced model with all-zero rates formats usd as 0.0",
    files: {
      ...rollout(turn("t1", count(100, 50))),
      [`${CFG}catalog.local.yaml`]:
        "models: [{id: gpt-6-2-sol, usage_usd_per_million: {uncached_input_tokens: 0, cached_input_tokens: 0, output_tokens: 0}}]\n",
    },
  },
  {
    name: "a priced model with tiny usd below 1e-4 uses Python exponent format",
    files: {
      ...rollout(
        turn("t1", count(5, 0, { cached_input_tokens: 0, cache_write_input_tokens: 0 })),
        turn("t2", count(1, 0, { cached_input_tokens: 0, cache_write_input_tokens: 0 })),
      ),
      [`${CFG}catalog.local.yaml`]:
        "models: [{id: gpt-6-2-sol, usage_usd_per_million: {uncached_input_tokens: 3, cached_input_tokens: 0, output_tokens: 0}}]\n",
    },
  },
  {
    name: "a priced model with 1e-07 usd uses Python two-digit exponent format",
    files: {
      ...rollout(turn("t1", count(1, 0, { cached_input_tokens: 0, cache_write_input_tokens: 0 }))),
      [`${CFG}catalog.local.yaml`]:
        "models: [{id: gpt-6-2-sol, usage_usd_per_million: {uncached_input_tokens: 0.1, cached_input_tokens: 0, output_tokens: 0}}]\n",
    },
  },
].map((spec) => ({ args: ["--sessions", "in"], from: "codex", ...spec }));

const assetsAbove = `../${CFG}assets.yaml`;
const codexOdd: Scenario[] = [
  ...[
    ["--since", "20261201T000000Z"],
    ["--map-from", "x"],
  ].map((args) => ({
    name: args.join(" "),
    files: rollout(turn("t1")),
    args,
  })),
  {
    name: "--assets above the working directory",
    files: rollout(turn("t1")),
    args: ["--assets", assetsAbove],
  },
  ...["--ledger", "--plans-dir"].flatMap((flag) =>
    ["~/x", "a/../x", "x/"].map((path) => ({
      name: `${flag} ${path}`,
      files: rollout(turn("t1")),
      args: [flag, path],
    })),
  ),
  ...[
    ["a torn line", turn("t1") + "{"],
    ["a byte order mark", "\ufeff" + turn("t1")],
    ["an escaped NUL", row("compacted", { note: "\u0000" })],
    ["a huge counter", turn("t1").replace('"output_tokens":7', '"output_tokens":9007199254740993')],
    ["a numeric turn ID", started(1) + done(1)],
    ["a naive timestamp", started("t1", {}, "2026-12-20T09:00:00") + done("t1")],
    ["a year before datetime", started("t1") + done("t1", {}, "0000-12-20T09:00:00Z")],
  ].map(([name = "", text = ""]) => ({ name, files: rollout(text) })),
  {
    name: "a session file over the limit",
    files: {
      ...rollout(turn("t1")),
      [`${CFG}assets.yaml`]: ENABLED + "    usage_source_bytes: 10\n",
    },
  },
  {
    name: "a decimal context_window",
    files: {
      ...rollout(turn("t1")),
      [`${CFG}catalog.local.yaml`]: flow(" 1234.0").replace("claude-opus-5-5", "gpt-6-2-sol"),
    },
  },
  { name: "a split ledger", files: { ...rollout(turn("t1")), [`${LEDGER}.order`]: "S" } },
  {
    name: "a ledger behind a byte order mark",
    files: { ...rollout(turn("t1")), [LEDGER]: "\ufeff" + recorded(1) },
  },
  {
    name: "a dangling rollout link",
    files: rollout(turn("t1")),
    links: { "work/in/rollout-x.jsonl": "gone" },
  },
];
const codexDeferred = codexOdd.map((spec) => ({ ...spec, args: [...CODEX, ...(spec.args ?? [])] }));

// One `--sessions` each: a repeated flag defers before the path is looked at.
const ODD_PATH = "a path form needs Python";
for (const [path, why, captures] of [
  ["~/x", ODD_PATH, true],
  ["in/", ODD_PATH, true],
  ["in/../in", ODD_PATH, true],
  ["", "blank path", false],
  ["missing", "only a manual single-run capture is decided without a sessions folder", false],
] as const)
  await test(`defers sessions '${path}'`, () => {
    const spec = {
      name: "",
      files: { ...rollout(turn("t1")), "home/x/rollout-a.jsonl": meta() + turn("t1") },
    };
    const dir = sandbox(spec);
    try {
      const args = ["--from", "codex", "--sessions", path, ...NOW];
      const before = snapshot(dir);
      const got = port(dir, spec, args);
      assert.equal(got.status === "defer" ? got.reason : got.status, why);
      assert.deepEqual(snapshot(dir), before);
      const expected = python(dir, spec, args);
      assert.ok(expected.status === "handled");
      assert.equal(expected.stdout.includes("1 recorded"), captures);
      assert.equal(expected.exitCode, captures ? 0 : 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

await test("a FIFO rollout defers unopened", () => {
  const dir = sandbox({ name: "", files: rollout(turn("t1")) });
  assert.equal(spawnSync("mkfifo", [join(dir, "work/in/rollout-f.jsonl")]).status, 0);
  try {
    assert.equal(port(dir, { name: "" }, CODEX).status, "defer");
    assert.ok(!readdirSync(join(dir, CFG)).includes("ledger.jsonl"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const climbing: Scenario[] = [
  {
    name: "a --sessions path under CODEX_HOME",
    files: { "home/.codex/sessions/rollout-a.jsonl": meta() + turn("t1") },
    links: { "work/link": "../home/.codex/sessions" },
    args: ["--from", "codex", "--sessions", "link/../sessions", ...NOW],
  },
];

await compare(codex);
await deferAll(codexDeferred, CODEX);
await climbAll(climbing, CODEX);
