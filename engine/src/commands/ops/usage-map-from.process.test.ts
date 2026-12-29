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
  compare,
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
import { appendBulk, MappedUsageSpool } from "./usage-store.ts";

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

void test("spill followed by CRLF ledger defer leaves writeGuard clear and removes temp dir", () => {
  const dir = sandbox({
    name: "spill-crlf-defer",
    files: {
      [`${PROJECTS}p/s.jsonl`]: claudeRow("first") + claudeRow("second"),
      [LEDGER]: '{"event":"usage","run_key":"k"}\r\n',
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
          envFor(dir, { name: "spill-crlf-defer" }),
          rows.map(({ key, body, usedMapping, isUnknown }) => ({
            key,
            usedMapping,
            isUnknown,
            line: (host: string) => JSON.stringify({ ...body, host_id: host }) + "\n",
          })),
          100,
        );
      },
      (error: unknown) => error instanceof Error && error.message.includes("ledger needs Python"),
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

void compare(parityScenarios);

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
    assert.deepEqual(ts2, py2);
    assert.equal(ts2.status, "handled");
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
    assert.deepEqual(ts3, py3);
    assert.equal(ts3.status, "handled");
    assert.ok(
      ts3.stdout.includes("1 recorded, 1 already recorded, 1 matched to plan threads, 0 unknown"),
    );
    assert.deepEqual(snapshot(ts), snapshot(py));
  } finally {
    rmSync(py, { recursive: true, force: true });
    rmSync(ts, { recursive: true, force: true });
  }
});

const deferScenarios: Scenario[] = [
  {
    name: "recentRuns window inference defers to Python",
    files: mappedFiles(
      claudeRow("req-1"),
      [{ id: "thread-a", ref: "PR-1", state: "closed", role: "implementer", harness: "t3" }],
      [{ threadId: "thread-a", recentRuns: [] }],
    ),
  },
  {
    name: "worktreePath window inference defers to Python",
    files: mappedFiles(
      claudeRow("req-1"),
      [{ id: "thread-a", ref: "PR-1", state: "closed", role: "implementer", harness: "t3" }],
      [{ threadId: "thread-a", worktreePath: "/repo" }],
    ),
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
  {
    name: "orchestrator role defers to Python",
    files: mappedFiles(claudeRow("req-1"), [
      { id: "thread-a", ref: "PR-1", state: "closed", role: "orchestrator", harness: "t3" },
    ]),
  },
  {
    name: "snapshot with invalid state defers to Python",
    files: mappedFiles(claudeRow("req-1"), [{ ...baseThread, state: "open" }]),
  },
  {
    name: "snapshot with missing state defers to Python",
    files: mappedFiles(claudeRow("req-1"), [
      { id: "thread-a", ref: "PR-1", role: "implementer", harness: "t3" },
    ]),
  },
  {
    name: "snapshot with invalid role defers to Python",
    files: mappedFiles(claudeRow("req-1"), [{ ...baseThread, role: "coordinator" }]),
  },
  {
    name: "snapshot with suspicious repo defers to Python",
    files: mappedFiles(claudeRow("req-1"), [baseThread], undefined, { repo: "org/example" }),
  },
  {
    name: "snapshot with duplicate thread IDs defers to Python",
    files: mappedFiles(claudeRow("req-1"), [baseThread, baseThread]),
  },
  {
    name: "snapshot with missing owner_thread defers to Python",
    files: mappedFiles(claudeRow("req-1"), [baseThread], undefined, {
      snapshotExtra: { owner_thread: "nope" },
    }),
  },
  {
    name: "snapshot with invalid other-harness row defers to Python",
    files: mappedFiles(claudeRow("req-1"), [baseThread, { id: "z", harness: "claude" }]),
  },
  {
    name: "snapshot with blank ref defers to Python",
    files: mappedFiles(claudeRow("req-1"), [{ ...baseThread, ref: " " }]),
  },
  {
    name: "snapshot with invalid work_type defers to Python",
    files: mappedFiles(claudeRow("req-1"), [{ ...baseThread, work_type: "BAD" }]),
  },
  {
    name: "snapshot with invalid wait_kind defers to Python",
    files: mappedFiles(claudeRow("req-1"), [{ ...baseThread, wait_kind: "timer" }]),
  },
  {
    name: "snapshot with non-boolean notifies defers to Python",
    files: mappedFiles(claudeRow("req-1"), [{ ...baseThread, notifies: "yes" }]),
  },
  {
    name: "snapshot with invalid signals defers to Python",
    files: mappedFiles(claudeRow("req-1"), [baseThread], undefined, {
      snapshotExtra: { signals: ["bad signal"] },
    }),
  },
];

void deferAll(deferScenarios, ["--from", "claude", ...NOW, ...mapArgs]);
