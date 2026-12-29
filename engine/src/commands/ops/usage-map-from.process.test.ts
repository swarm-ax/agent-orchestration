import assert from "node:assert/strict";
import fs, { readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { mock } from "node:test";

import { resetWrite, writeGuard } from "../../slice-router/wrote.ts";
import {
  CFG,
  LEDGER,
  NOW,
  PROJECTS,
  deferAll,
  envFor,
  port,
  python,
  sandbox,
  snapshot,
  type Files,
  type Scenario,
} from "./usage-harness.process.test.ts";
import { mappedSessionRows } from "./usage-sessions.ts";
import { appendBulk, MappedUsageSpool, orchScriptPath } from "./usage-store.ts";

function doubleQuote(value: string): string {
  let out = "";
  for (const ch of value) out += '\\"$`'.includes(ch) ? `\\${ch}` : ch;
  return `"${out}"`;
}

const PY_ORCH = orchScriptPath() + ".py";
const PY_REPLAY = `python3 ${PY_ORCH} usage`;
const TS_REPLAY = `sh ${doubleQuote(orchScriptPath())} usage`;

/**
 * Python still prints `python3 <skill>/scripts/orch.py usage` until the Python freeze lifts;
 * TypeScript intentionally emits `sh "<skill>/scripts/orch" usage`.
 */
function normalizeReplay(result: ReturnType<typeof python>): ReturnType<typeof python> {
  if (result.status !== "handled") return result;
  return { ...result, stdout: result.stdout.replaceAll(PY_REPLAY, TS_REPLAY) };
}

const EVIDENCE_PATH = "work/thread.json";
const PLANS_DIR = "work/plans";

const claudeRow = (
  requestId: string,
  sessionId = "session-a",
  extra: Record<string, unknown> = {},
): string =>
  JSON.stringify({
    type: "assistant",
    sessionId,
    requestId,
    timestamp: "2026-12-20T09:00:00Z",
    ...extra,
    message: { model: "claude-opus-5-5", usage: { output_tokens: 1 } },
  }) + "\n";

const evidence = (threads: unknown[]): string => JSON.stringify({ threads });

const snapshotJson = (
  threads: unknown[],
  repo = "example",
  extra: Record<string, unknown> = {},
): string => JSON.stringify({ repo, threads, ...extra });

const codexRollout = (source: unknown, tier: boolean): string =>
  [
    { type: "session_meta", payload: { id: "session-a", source } },
    ...(tier
      ? [
          {
            type: "event_msg",
            payload: { type: "thread_settings_applied", thread_settings: { service_tier: "fast" } },
          },
        ]
      : []),
    {
      type: "event_msg",
      timestamp: "2026-12-20T09:00:00Z",
      payload: { type: "task_started", turn_id: "turn-1" },
    },
    {
      type: "event_msg",
      timestamp: "2026-12-20T09:01:00Z",
      payload: {
        type: "token_count",
        info: {
          last_token_usage: { input_tokens: 5, output_tokens: 1 },
          total_token_usage: { input_tokens: 5, output_tokens: 1 },
        },
      },
    },
    {
      type: "event_msg",
      timestamp: "2026-12-20T09:02:00Z",
      payload: { type: "task_complete", turn_id: "turn-1" },
    },
  ]
    .map((entry) => JSON.stringify(entry))
    .join("\n") + "\n";

const baseThread = {
  id: "thread-a",
  ref: "PR-1",
  state: "closed",
  role: "implementer",
  harness: "t3",
};

const spoolDirs = (): string[] =>
  readdirSync(tmpdir()).filter((name) => name.startsWith("orch-usage-spool-"));

const mapArgs = [
  "--sessions",
  "sessions",
  "--map-from",
  "t3",
  "thread.json",
  "--plans-dir",
  "plans",
];

const mappedFiles = (
  transcript: string,
  snapshotThreads: unknown[],
  mapThreads?: unknown[],
  options: { repo?: string; snapshotExtra?: Record<string, unknown>; file?: string } = {},
): Files => ({
  [`work/sessions/${options.file ?? "transcript.jsonl"}`]: transcript,
  [EVIDENCE_PATH]: evidence(
    mapThreads ?? [{ threadId: "thread-a", providerThreadId: "session-a" }],
  ),
  [`${PLANS_DIR}/plan.threads.json`]: snapshotJson(
    snapshotThreads,
    options.repo,
    options.snapshotExtra,
  ),
});

void test("MappedUsageSpool stays in memory below threshold and preserves order", () => {
  resetWrite();
  const spool = new MappedUsageSpool(1024);
  try {
    spool.write({ run: "r1", n: 1 });
    spool.write({ run: "r2", n: 2 });
    assert.equal(spool.spilled, false);
    assert.deepEqual(
      [...spool.readLines()].map((line) => JSON.parse(line) as unknown),
      [
        { run: "r1", n: 1 },
        { run: "r2", n: 2 },
      ],
    );
    assert.equal(writeGuard(["usage", "--from", "claude"]), undefined);
  } finally {
    spool.close();
  }
});

void test("MappedUsageSpool spills, streams across chunk boundaries, marks no write, and cleans up", () => {
  resetWrite();
  const before = new Set(spoolDirs());
  const payload = "x".repeat(40_000);
  const spool = new MappedUsageSpool(1);
  try {
    for (let index = 0; index < 4; index++) spool.write({ index, payload });
    assert.equal(spool.spilled, true);
    assert.equal(writeGuard(["usage", "--from", "claude"]), undefined);
    const items = [...spool.readLines()].map(
      (line) => JSON.parse(line) as { index: number; payload: string },
    );
    assert.deepEqual(
      items.map((item) => item.index),
      [0, 1, 2, 3],
    );
    assert.ok(items.every((item) => item.payload === payload));
  } finally {
    spool.close();
  }
  assert.deepEqual(
    spoolDirs().filter((name) => !before.has(name)),
    [],
  );
});

void test("MappedUsageSpool cleans up spillDir when openSync throws after mkdtempSync", () => {
  const before = new Set(spoolDirs());
  const spool = new MappedUsageSpool(1);
  const failOpen = mock.method(fs, "openSync", () => {
    throw Object.assign(new Error("boom"), { code: "EACCES" });
  });
  syncBuiltinESMExports();
  try {
    assert.throws(
      () => spool.write({ run: "r1" }),
      (error: unknown) => error instanceof Error && error.message.includes("boom"),
    );
  } finally {
    failOpen.mock.restore();
    syncBuiltinESMExports();
    spool.close();
  }
  assert.deepEqual(
    spoolDirs().filter((name) => !before.has(name)),
    [],
  );
});

void test("spill followed by malformed ledger defer leaves writeGuard clear and removes temp dir", () => {
  const dir = sandbox({
    name: "spill-malformed-defer",
    files: {
      [`${PROJECTS}p/s.jsonl`]: claudeRow("first") + claudeRow("second"),
      [LEDGER]: "{bad}\n",
    },
  });
  const before = new Set(spoolDirs());
  resetWrite();
  try {
    const { rows } = mappedSessionRows(
      {
        source: "claude",
        root: join(dir, PROJECTS),
        limit: 1024 * 1024,
        assets: join(dir, CFG, "assets.yaml"),
      },
      new Map([["session-a", "thread-a"]]),
      () => ({ role: "unknown", ref: undefined, repo: undefined }),
      () => ({ role: "implementer", ref: "PR-1", repo: "example" }),
      1,
    );
    assert.equal(rows.length, 2);
    assert.throws(
      () => {
        appendBulk(
          join(dir, LEDGER),
          envFor(dir, { name: "spill-malformed-defer" }),
          rows.map(({ key, body, usedMapping, isUnknown }) => ({
            key,
            usedMapping,
            isUnknown,
            line: (host: string) => JSON.stringify({ ...body, host_id: host }) + "\n",
          })),
          100,
        );
      },
      (error: unknown) =>
        error instanceof Error && error.message.includes("ledger row needs Python"),
    );
    assert.equal(writeGuard(["usage", "--from", "claude"]), undefined);
    assert.deepEqual(
      spoolDirs().filter((name) => !before.has(name)),
      [],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const parityScenarios: Scenario[] = [
  {
    name: "mapped since preserves cutoff and skip flag on replay",
    files: mappedFiles(
      claudeRow("req-1", "session-a") +
        claudeRow("older", "session-a", { timestamp: "2026-12-20T07:00:00Z" }),
      [baseThread],
    ),
    args: [...mapArgs, "--since", "2026-12-20T08:00:00Z", "--skip-incomplete"],
    runs: 2,
  },
  {
    name: "recentRuns with 1-digit fractional ISO timestamp matches Python",
    args: mapArgs,
    files: mappedFiles(
      claudeRow("req-win", "session-win", { cwd: "/repo" }),
      [baseThread],
      [
        {
          thread: { threadId: "thread-a", worktreePath: "/repo" },
          recentRuns: [
            {
              executedModel: "claude-opus-5-5",
              startedAt: "2026-12-20T08:55:00.5Z",
              completedAt: "2026-12-20T09:05:00Z",
            },
          ],
        },
      ],
    ),
  },
  {
    name: "explicit providerThreadId capture and idempotent replay",
    files: mappedFiles(claudeRow("first"), [
      { id: "thread-a", ref: "PR-1", state: "closed", role: "implementer", harness: "t3" },
    ]),
    args: mapArgs,
    runs: 2,
  },
  {
    name: "sidechain rows are excluded from mapped attribution and counted as unknown",
    files: mappedFiles(
      claudeRow("main-1", "session-a") +
        claudeRow("side-1", "session-a", { isSidechain: true, agentId: "session-a" }),
      [{ id: "thread-a", ref: "PR-1", state: "closed", role: "implementer", harness: "t3" }],
    ),
    args: mapArgs,
  },
  {
    name: "native attribution takes precedence over mapped attribution",
    files: mappedFiles(claudeRow("req-1", "session-a"), [
      { id: "session-a", ref: "NATIVE-1", state: "closed", role: "reviewer", harness: "claude" },
      { id: "thread-a", ref: "MAPPED-1", state: "closed", role: "implementer", harness: "t3" },
    ]),
    args: mapArgs,
  },
  {
    name: "input duplicates across session files are counted separately from already recorded",
    files: {
      ...mappedFiles(claudeRow("dup-1", "session-a"), [baseThread]),
      "work/sessions/other.jsonl": claudeRow("dup-1", "session-a"),
    },
    args: mapArgs,
  },
  {
    name: "mapped codex preserves encoded turn spelling",
    from: "codex",
    files: mappedFiles(
      codexRollout("cli", false).replaceAll("turn-1", "turn%2D1"),
      [baseThread],
      undefined,
      {
        file: "rollout-a.jsonl",
      },
    ),
    args: mapArgs,
    runs: 2,
  },
  {
    name: "mapped codex capture without tier matches Python",
    from: "codex",
    files: mappedFiles(codexRollout("cli", false), [baseThread], undefined, {
      file: "rollout-a.jsonl",
    }),
    args: mapArgs,
    runs: 2,
  },
  {
    name: "mapped codex subagent rollout is excluded from mapped attribution",
    from: "codex",
    files: mappedFiles(codexRollout({ subagent: {} }, false), [baseThread], undefined, {
      file: "rollout-a.jsonl",
    }),
    args: mapArgs,
  },
  {
    name: "mapped codex subagent ignores native orchestrator role",
    from: "codex",
    files: mappedFiles(
      codexRollout({ subagent: {} }, false),
      [{ ...baseThread, id: "session-a", role: "orchestrator", harness: "codex" }, baseThread],
      undefined,
      { file: "rollout-a.jsonl" },
    ),
    args: mapArgs,
  },
  {
    name: "providerThreadId containing slash is rejected by RUN_ID",
    files: mappedFiles(
      claudeRow("req-1", "a/b"),
      [baseThread],
      [
        { threadId: "thread-a", providerThreadId: "a/b" },
        { threadId: "thread-a", providerThreadId: "session-a" },
      ],
    ),
    args: mapArgs,
  },
  {
    name: "ambiguous providerThreadId mappings stay unknown",
    files: mappedFiles(
      claudeRow("req-1"),
      [baseThread, { ...baseThread, id: "thread-b", ref: "PR-2" }],
      [
        { threadId: "thread-a", providerThreadId: "session-a" },
        { threadId: "thread-b", providerThreadId: "session-a" },
      ],
    ),
    args: mapArgs,
  },
  {
    name: "unmatched mapped session is counted as unknown",
    files: mappedFiles(claudeRow("req-1"), []),
    args: mapArgs,
  },
  {
    name: "duplicate, recorded, and invalid IDs match Python",
    files: mappedFiles(claudeRow("req-1") + claudeRow("x y"), [baseThread]),
    args: mapArgs,
    runs: 2,
  },
];

for (const spec of parityScenarios)
  void test(spec.name, () => {
    const [py, ts] = [sandbox(spec), sandbox(spec)];
    const args = ["--from", spec.from ?? "claude", ...NOW, ...(spec.args ?? [])];
    try {
      for (let run = 0; run < (spec.runs ?? 1); run++) {
        const expected = python(py, spec, args);
        assert.equal(expected.status === "handled" && expected.exitCode, 0);
        const actual = port(ts, spec, args);
        if (run > 0 && actual.status === "handled" && actual.stdout.includes("re-import into")) {
          assert.ok(actual.stdout.includes(TS_REPLAY), `expected ${TS_REPLAY} in ${actual.stdout}`);
        }
        assert.deepEqual(actual, normalizeReplay(expected));
        assert.deepEqual(snapshot(ts), snapshot(py));
      }
    } finally {
      rmSync(py, { recursive: true, force: true });
      rmSync(ts, { recursive: true, force: true });
    }
  });

const readTierRows = (dir: string): Record<string, unknown>[] =>
  readFileSync(join(dir, LEDGER), "utf8")
    .trim()
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>);

void test("mapped Claude and Codex rows with tier set tier_thread to the T3 alias", () => {
  const cases: { name: string; from: string; files: Files }[] = [
    {
      name: "claude speed standard",
      from: "claude",
      files: mappedFiles(
        JSON.stringify({
          type: "assistant",
          sessionId: "session-a",
          requestId: "req-tier",
          timestamp: "2026-12-20T09:00:00Z",
          message: {
            model: "claude-opus-5-5",
            usage: { output_tokens: 1, speed: "standard" },
          },
        }) + "\n",
        [baseThread],
      ),
    },
    {
      name: "codex service_tier fast",
      from: "codex",
      files: mappedFiles(codexRollout("cli", true), [baseThread], undefined, {
        file: "rollout-a.jsonl",
      }),
    },
  ];
  for (const item of cases) {
    const spec: Scenario = { name: item.name, files: item.files };
    const args = ["--from", item.from, ...NOW, ...mapArgs];
    const [py, ts] = [sandbox(spec), sandbox(spec)];
    try {
      const pyOut = python(py, spec, args);
      const tsOut = port(ts, spec, args);
      assert.deepEqual(tsOut, pyOut, item.name);
      assert.equal(tsOut.status, "handled", item.name);
      const rows = readTierRows(ts);
      assert.equal(rows.length, 1, item.name);
      assert.equal(rows[0]?.tier_thread, "thread-a", item.name);
      assert.deepEqual(snapshot(ts), snapshot(py), item.name);
    } finally {
      rmSync(py, { recursive: true, force: true });
      rmSync(ts, { recursive: true, force: true });
    }
  }
});

void test("mapped usage matches Python across new entry appended after first capture", () => {
  const snap = [
    { id: "thread-a", ref: "PR-1", state: "closed", role: "implementer", harness: "t3" },
  ];
  const spec: Scenario = {
    name: "mapped-append",
    files: mappedFiles(claudeRow("first"), snap),
  };
  const args = ["--from", "claude", ...NOW, ...mapArgs];
  const [py, ts] = [sandbox(spec), sandbox(spec)];
  try {
    const py1 = python(py, spec, args);
    const ts1 = port(ts, spec, args);
    assert.deepEqual(ts1, py1);
    assert.equal(ts1.status, "handled");
    assert.ok(
      ts1.stdout.includes("1 recorded, 0 already recorded, 1 matched to plan threads, 0 unknown"),
    );

    const ledgerPath = join(ts, LEDGER);
    const beforeBytes = readFileSync(ledgerPath);
    utimesSync(ledgerPath, 1, 1);
    const beforeMtime = fs.statSync(ledgerPath).mtimeMs;

    const py2 = python(py, spec, args);
    const ts2 = port(ts, spec, args);
    assert.equal(ts2.status, "handled");
    assert.ok(ts2.stdout.includes(TS_REPLAY), `expected ${TS_REPLAY} in ${ts2.stdout}`);
    assert.deepEqual(ts2, normalizeReplay(py2));
    assert.ok(
      ts2.stdout.includes("0 recorded, 1 already recorded, 0 matched to plan threads, 0 unknown"),
    );
    assert.deepEqual(readFileSync(ledgerPath), beforeBytes);
    assert.equal(fs.statSync(ledgerPath).mtimeMs, beforeMtime);

    const transcript2 = claudeRow("first") + claudeRow("second");
    writeFileSync(join(py, "work/sessions/transcript.jsonl"), transcript2);
    writeFileSync(join(ts, "work/sessions/transcript.jsonl"), transcript2);

    const py3 = python(py, spec, args);
    const ts3 = port(ts, spec, args);
    assert.equal(ts3.status, "handled");
    assert.ok(ts3.stdout.includes(TS_REPLAY), `expected ${TS_REPLAY} in ${ts3.stdout}`);
    assert.deepEqual(ts3, normalizeReplay(py3));
    assert.ok(
      ts3.stdout.includes("1 recorded, 1 already recorded, 1 matched to plan threads, 0 unknown"),
    );
    assert.deepEqual(snapshot(ts), snapshot(py));
  } finally {
    rmSync(py, { recursive: true, force: true });
    rmSync(ts, { recursive: true, force: true });
  }
});

void test("snapshot with invalid UTF-8 is skipped like Python", () => {
  const spec: Scenario = {
    name: "snapshot with invalid UTF-8 is skipped like Python",
    files: mappedFiles(claudeRow("req-1"), [baseThread]),
  };
  const [py, ts] = [sandbox(spec), sandbox(spec)];
  const args = ["--from", "claude", ...NOW, ...mapArgs];
  try {
    const invalid = Uint8Array.from([0x7b, 0xff, 0x7d]);
    writeFileSync(join(py, PLANS_DIR, "plan.threads.json"), invalid);
    writeFileSync(join(ts, PLANS_DIR, "plan.threads.json"), invalid);
    const expected = python(py, spec, args);
    const actual = port(ts, spec, args);
    assert.equal(actual.status, "handled", spec.name);
    assert.deepEqual(actual, normalizeReplay(expected), spec.name);
    assert.deepEqual(snapshot(ts), snapshot(py), spec.name);
  } finally {
    rmSync(py, { recursive: true, force: true });
    rmSync(ts, { recursive: true, force: true });
  }
});

for (const startedAt of [
  "20261220T085500Z",
  "20261220T085500+0000",
  "2026W517T085500Z",
  "2026-W51-7T08:55:00Z",
  "2026-12-19T24:00:00Z",
]) {
  void test(`recentRuns defers ${startedAt} and Python attributes the session`, () => {
    const spec: Scenario = {
      name: startedAt,
      files: mappedFiles(
        claudeRow("req-win", "session-win", { cwd: "/repo" }),
        [baseThread],
        [
          {
            thread: { threadId: "thread-a", worktreePath: "/repo", providerThreadId: "other" },
            recentRuns: [
              {
                executedModel: "claude-opus-5-5",
                startedAt,
                completedAt: "2026-12-20T09:05:00Z",
              },
            ],
          },
        ],
      ),
    };
    const dir = sandbox(spec);
    const args = ["--from", "claude", ...NOW, ...mapArgs];
    try {
      const before = snapshot(dir);
      assert.equal(port(dir, spec, args).status, "defer");
      assert.deepEqual(snapshot(dir), before);
      const expected = python(dir, spec, args);
      assert.equal(expected.status === "handled" && expected.exitCode, 0);
      assert.ok(expected.status === "handled");
      const matched = expected.stdout.includes("1 matched to plan threads, 0 unknown");
      // Python 3.14 added support for hour 24.
      const unsupportedHour =
        startedAt.includes("T24:") &&
        expected.stdout.includes("0 matched to plan threads, 1 unknown");
      assert.ok(matched || unsupportedHour, expected.stdout);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

const handledScenarios: Scenario[] = [
  {
    name: "orchestrator role sets thread_key and repo matching Python",
    files: mappedFiles(claudeRow("req-orch"), [
      { id: "thread-a", ref: "PR-1", state: "closed", role: "orchestrator", harness: "t3" },
    ]),
  },
  {
    name: "recentRuns window inference matches Claude row by cwd, model, and timestamp",
    files: mappedFiles(
      claudeRow("req-win", "session-win", { cwd: "/repo" }),
      [baseThread],
      [
        {
          thread: { threadId: "thread-a", worktreePath: "/repo" },
          recentRuns: [
            {
              executedModel: "claude-opus-5-5",
              startedAt: "2026-12-20T08:55:00Z",
              completedAt: "2026-12-20T09:05:00Z",
            },
          ],
        },
      ],
    ),
  },
  {
    name: "recentRuns empty array yields no match and matches Python refusal",
    files: {
      ...mappedFiles(claudeRow("req-1"), [baseThread], [{ threadId: "thread-a", recentRuns: [] }]),
      [LEDGER]: "",
    },
  },
  {
    name: "worktreePath fallback window matches Claude row by createdAt and updatedAt",
    files: mappedFiles(
      claudeRow("req-broad", "session-broad", { cwd: "/repo" }),
      [baseThread],
      [
        {
          threadId: "thread-a",
          worktreePath: "/repo",
          model: "claude-opus-5-5",
          createdAt: "2026-12-20T08:50:00Z",
          updatedAt: "2026-12-20T09:10:00Z",
        },
      ],
    ),
  },
  {
    name: "worktreePath without timestamps yields no match and matches Python refusal",
    files: {
      ...mappedFiles(
        claudeRow("req-1"),
        [baseThread],
        [{ threadId: "thread-a", worktreePath: "/repo" }],
      ),
      [LEDGER]: "",
    },
  },
  {
    name: "occupied window from explicit mapping suppresses inferred match",
    files: mappedFiles(
      claudeRow("req-exp", "session-exp", { cwd: "/repo" }) +
        claudeRow("req-other", "session-other", { cwd: "/repo" }),
      [baseThread],
      [
        {
          thread: {
            threadId: "thread-a",
            providerThreadId: "session-exp",
            worktreePath: "/repo",
          },
          recentRuns: [
            {
              model: "claude-opus-5-5",
              startedAt: "2026-12-20T08:55:00Z",
              completedAt: "2026-12-20T09:05:00Z",
            },
          ],
        },
      ],
    ),
  },
  {
    name: "codex turn_context matches worktreePath window inference",
    from: "codex",
    files: mappedFiles(
      [
        { type: "session_meta", payload: { id: "session-cx", cwd: "/repo", source: "cli" } },
        {
          type: "event_msg",
          timestamp: "2026-12-20T09:00:00Z",
          payload: { type: "task_started", turn_id: "turn-1" },
        },
        {
          type: "turn_context",
          payload: { turn_id: "turn-1", model: "gpt-5.4" },
        },
        {
          type: "event_msg",
          timestamp: "2026-12-20T09:01:00Z",
          payload: {
            type: "token_count",
            info: {
              last_token_usage: { input_tokens: 5, output_tokens: 1 },
              total_token_usage: { input_tokens: 5, output_tokens: 1 },
            },
          },
        },
        {
          type: "event_msg",
          timestamp: "2026-12-20T09:02:00Z",
          payload: { type: "task_complete", turn_id: "turn-1" },
        },
      ]
        .map((entry) => JSON.stringify(entry))
        .join("\n") + "\n",
      [baseThread],
      [
        {
          thread: { threadId: "thread-a", worktreePath: "/repo" },
          recentRuns: [
            {
              executedModel: "gpt-5.4",
              startedAt: "2026-12-20T08:55:00Z",
              completedAt: "2026-12-20T09:05:00Z",
            },
          ],
        },
      ],
      { file: "rollout-a.jsonl" },
    ),
  },
  {
    name: "codex task_started without turn_context occupies window before model evidence arrives",
    from: "codex",
    files: {
      ...mappedFiles(
        [
          { type: "session_meta", payload: { id: "session-exp", cwd: "/repo", source: "cli" } },
          {
            type: "event_msg",
            timestamp: "2026-12-20T09:00:00Z",
            payload: { type: "task_started", turn_id: "turn-exp" },
          },
        ]
          .map((entry) => JSON.stringify(entry))
          .join("\n") + "\n",
        [baseThread],
        [
          {
            thread: {
              threadId: "thread-a",
              providerThreadId: "session-exp",
              worktreePath: "/repo",
            },
            recentRuns: [
              {
                executedModel: "gpt-5.4",
                startedAt: "2026-12-20T08:55:00Z",
                completedAt: "2026-12-20T09:05:00Z",
              },
            ],
          },
        ],
        { file: "rollout-exp.jsonl" },
      ),
      "work/sessions/rollout-other.jsonl":
        [
          { type: "session_meta", payload: { id: "session-other", cwd: "/repo", source: "cli" } },
          {
            type: "event_msg",
            timestamp: "2026-12-20T09:00:00Z",
            payload: { type: "task_started", turn_id: "turn-other" },
          },
          { type: "turn_context", payload: { turn_id: "turn-other", model: "gpt-5.4" } },
          {
            type: "event_msg",
            timestamp: "2026-12-20T09:01:00Z",
            payload: {
              type: "token_count",
              info: {
                last_token_usage: { input_tokens: 5, output_tokens: 1 },
                total_token_usage: { input_tokens: 5, output_tokens: 1 },
              },
            },
          },
          {
            type: "event_msg",
            timestamp: "2026-12-20T09:02:00Z",
            payload: { type: "task_complete", turn_id: "turn-other" },
          },
        ]
          .map((entry) => JSON.stringify(entry))
          .join("\n") + "\n",
    },
  },
  {
    name: "window inference rejects session ID containing slash so valid session maps uniquely",
    files: mappedFiles(
      claudeRow("req-bad", "a/b", { cwd: "/repo" }) +
        claudeRow("req-good", "session-good", { cwd: "/repo" }),
      [baseThread],
      [
        {
          thread: { threadId: "thread-a", worktreePath: "/repo" },
          recentRuns: [
            {
              executedModel: "claude-opus-5-5",
              startedAt: "2026-12-20T08:55:00Z",
              completedAt: "2026-12-20T09:05:00Z",
            },
          ],
        },
      ],
    ),
  },
  {
    name: "multi-file --map-from combines explicit occupancy and window inference across files",
    args: [
      "--sessions",
      "sessions",
      "--map-from",
      "t3",
      "thread.json",
      "thread-2.json",
      "--plans-dir",
      "plans",
    ],
    files: {
      ...mappedFiles(
        claudeRow("req-explicit", "session-explicit", { cwd: "/repo" }) +
          claudeRow("req-inferred", "session-inferred", { cwd: "/repo-2" }),
        [
          { ...baseThread, id: "thread-a", ref: "PR-1" },
          { ...baseThread, id: "thread-b", ref: "PR-2" },
        ],
        [{ threadId: "thread-a", providerThreadId: "session-explicit" }],
      ),
      "work/thread-2.json": evidence([
        {
          thread: { threadId: "thread-b", worktreePath: "/repo-2" },
          recentRuns: [
            {
              executedModel: "claude-opus-5-5",
              startedAt: "2026-12-20T08:55:00Z",
              completedAt: "2026-12-20T09:05:00Z",
            },
          ],
        },
      ]),
    },
  },
  {
    name: "snapshot with invalid JSON is skipped like Python",
    files: {
      ...mappedFiles(claudeRow("req-1"), [baseThread]),
      [`${PLANS_DIR}/plan.threads.json`]: "{not json",
    },
  },
  {
    name: "snapshot with a BOM in its ref matches Python",
    files: mappedFiles(claudeRow("req-1"), [{ ...baseThread, ref: "\ufeff" }]),
  },
  ...["NaN", "Infinity", "-Infinity", "1e400", String.raw`"a\u0000b"`].map((extra) => ({
    name: `--map-from JSON with ${extra} in an unused field matches Python`,
    files: {
      ...mappedFiles(claudeRow("req-1", "NaN"), [baseThread]),
      [EVIDENCE_PATH]: `{"threads":[{"thread":{"threadId":"thread-a","providerThreadId":"NaN","extra":${extra}}}]}`,
    },
  })),
  {
    name: "recentRuns with fractional seconds, space separator and compact offsets match Python",
    files: mappedFiles(
      claudeRow("req-win", "session-win", { cwd: "/repo" }),
      [baseThread],
      [
        {
          thread: { threadId: "thread-a", worktreePath: "/repo" },
          recentRuns: [
            {
              executedModel: "claude-opus-5-5",
              startedAt: "2026-12-20 10:55:00.5+0200",
              completedAt: "2026-12-20T11:05:00+02",
            },
            {
              executedModel: "claude-opus-5-5",
              startedAt: "2026-12-20T08:55:00",
              completedAt: "not-a-timestamp",
            },
          ],
        },
      ],
    ),
  },
];

function checkHandled(spec: Scenario): void {
  void test(spec.name, () => {
    const [py, ts] = [sandbox(spec), sandbox(spec)];
    const args = ["--from", spec.from ?? "claude", ...NOW, ...(spec.args ?? mapArgs)];
    try {
      const expected = python(py, spec, args);
      const actual = port(ts, spec, args);
      assert.equal(actual.status, "handled", spec.name);
      assert.deepEqual(actual, normalizeReplay(expected), spec.name);
      assert.deepEqual(snapshot(ts), snapshot(py), spec.name);
    } finally {
      rmSync(py, { recursive: true, force: true });
      rmSync(ts, { recursive: true, force: true });
    }
  });
}

for (const spec of handledScenarios) checkHandled(spec);

const deferScenarios: Scenario[] = [
  {
    name: "snapshot with unhashable owner_thread defers to Python",
    files: mappedFiles(claudeRow("req-1"), [baseThread], undefined, {
      snapshotExtra: { owner_thread: [] },
    }),
  },
  {
    name: "markdown plan file defers to Python",
    files: {
      ...mappedFiles(claudeRow("req-1"), [
        { id: "thread-a", ref: "PR-1", state: "closed", role: "implementer", harness: "t3" },
      ]),
      [`${PLANS_DIR}/plan.md`]: "# plan\n",
    },
  },
];

const snapshotScenarios: Scenario[] = [
  {
    name: "snapshot with invalid state is skipped like Python",
    files: mappedFiles(claudeRow("req-1"), [{ ...baseThread, state: "open" }]),
  },
  {
    name: "snapshot with missing state is skipped like Python",
    files: mappedFiles(claudeRow("req-1"), [
      { id: "thread-a", ref: "PR-1", role: "implementer", harness: "t3" },
    ]),
  },
  {
    name: "snapshot with invalid role is skipped like Python",
    files: mappedFiles(claudeRow("req-1"), [{ ...baseThread, role: "coordinator" }]),
  },
  {
    name: "snapshot with suspicious repo is skipped like Python",
    files: mappedFiles(claudeRow("req-1"), [baseThread], undefined, { repo: "org/example" }),
  },
  {
    name: "snapshot with duplicate thread IDs is skipped like Python",
    files: mappedFiles(claudeRow("req-1"), [baseThread, baseThread]),
  },
  {
    name: "snapshot with missing owner_thread is skipped like Python",
    files: mappedFiles(claudeRow("req-1"), [baseThread], undefined, {
      snapshotExtra: { owner_thread: "nope" },
    }),
  },
  {
    name: "snapshot with invalid other-harness row is skipped like Python",
    files: mappedFiles(claudeRow("req-1"), [baseThread, { id: "z", harness: "claude" }]),
  },
  {
    name: "snapshot with blank ref is skipped like Python",
    files: mappedFiles(claudeRow("req-1"), [{ ...baseThread, ref: " " }]),
  },
  {
    name: "snapshot with invalid work_type is skipped like Python",
    files: mappedFiles(claudeRow("req-1"), [{ ...baseThread, work_type: "BAD" }]),
  },
  {
    name: "snapshot with invalid wait_kind is skipped like Python",
    files: mappedFiles(claudeRow("req-1"), [{ ...baseThread, wait_kind: "timer" }]),
  },
  {
    name: "snapshot with non-boolean notifies is skipped like Python",
    files: mappedFiles(claudeRow("req-1"), [{ ...baseThread, notifies: "yes" }]),
  },
  {
    name: "snapshot with invalid signals is skipped like Python",
    files: mappedFiles(claudeRow("req-1"), [baseThread], undefined, {
      snapshotExtra: { signals: ["bad signal"] },
    }),
  },
];

void deferAll(deferScenarios, ["--from", "claude", ...NOW, ...mapArgs]);

for (const spec of snapshotScenarios) checkHandled(spec);
