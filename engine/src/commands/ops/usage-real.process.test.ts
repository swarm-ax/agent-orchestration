import assert from "node:assert/strict";
import { renameSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import {
  CFG,
  ENABLED,
  LEDGER,
  NOW,
  port,
  python,
  recorded,
  sandbox,
  snapshot,
  type Scenario,
} from "./usage-harness.process.test.ts";

const START = "2026-11-20T20:00:00Z";
const END = "2026-11-20T20:01:00.123Z";
const CATALOG = "models: [{id: engine-a, context_window: 1000}]\n";
const MANUAL = ["--from", "manual", "--role", "orchestrator"];
const CODEX = ["--from", "codex", "--role", "implementer", "--input", "rollout.jsonl"];
const T3 = ["--from", "t3", "--input", "export.json"];

const run = (id: string, extra: object = {}) => ({
  runId: id,
  status: "completed",
  completedAt: END,
  ...extra,
});

const plan = (role: string, harness: string) => ({
  repo: "project",
  threads: [{ id: "worker", ref: "#42", state: "running", role, harness }],
});

const event = (type: string, payload: object, timestamp = START) => ({
  type: "event_msg",
  timestamp,
  payload: { type, ...payload },
});
const rollout =
  [
    { type: "session_meta", payload: { id: "worker", source: { subagent: {} } } },
    event("task_started", { turn_id: "unknown" }),
    event("task_complete", { turn_id: "unknown" }),
    event("thread_settings_applied", { thread_settings: { service_tier: "ultrafast" } }),
    event("task_started", { turn_id: "fast" }),
    event("thread_settings_applied", { thread_settings: { service_tier: "default" } }),
    event("task_complete", { turn_id: "fast" }),
    event("task_started", { turn_id: "standard" }),
    event("task_complete", { turn_id: "standard" }),
  ]
    .map((row) => JSON.stringify(row))
    .join("\n") + "\n";

type Step = { args: string[]; exit?: number; archive?: boolean; directory?: string };

function parity(spec: Scenario, steps: Step[]): void {
  void test(spec.name, () => {
    const py = sandbox(spec);
    const ts = sandbox(spec);
    try {
      for (const { args, exit = 0, archive, directory } of steps) {
        if (archive === true) {
          for (const root of [py, ts])
            renameSync(join(root, LEDGER), join(root, LEDGER + ".archive-0000000000000001"));
        }
        const argv = [...NOW, ...args];
        const expected = python(py, spec, argv);
        assert.equal(expected.status, "handled");
        assert.equal(expected.exitCode, exit, expected.stdout + expected.stderr);
        assert.deepEqual(port(ts, spec, argv), expected);
        assert.deepEqual(snapshot(ts), snapshot(py));
        if (directory !== undefined) {
          for (const root of [py, ts])
            assert.ok(statSync(join(root, "work", directory)).isDirectory());
        }
      }
    } finally {
      for (const root of [py, ts]) rmSync(root, { recursive: true, force: true });
    }
  });
}

parity(
  {
    name: "single Codex captures the settings in effect when each turn starts",
    files: {
      "work/rollout.jsonl": rollout,
      [`${CFG}plans/work.threads.json`]: JSON.stringify(plan("implementer", "codex")),
    },
  },
  ["unknown", "fast", "standard"].map((id) => ({ args: [...CODEX, "--run-id", id] })),
);

parity(
  {
    name: "manual model and estimates resolve an explicit catalog and retain the explicit ref",
    files: { "work/catalog.yaml": CATALOG, [LEDGER]: '{"event":"complete","repo":"example"}\n' },
  },
  [
    { args: [...MANUAL, "--run-id", "bad", "--refresh-from", "typo:before"], exit: 1 },
    {
      args: [
        ...MANUAL,
        "--run-id",
        "before",
        "--ref",
        "#42",
        "--model",
        "engine-a",
        "--estimate",
        "context_input_tokens=250",
        "--catalog",
        "catalog.yaml",
      ],
    },
    {
      args: [
        ...MANUAL,
        "--run-id",
        "after",
        "--estimate",
        "context_input_tokens=250",
        "--catalog",
        "catalog.yaml",
      ],
    },
  ],
);

parity(
  {
    name: "bulk T3 captures flat, nested and wrapped terminal runs with attribution and tier metadata",
    files: {
      "work/export.json": JSON.stringify({
        structuredContent: {
          thread: { threadId: "worker" },
          recentRuns: [
            run("run-a", {
              startedAt: START,
              effectiveServiceTier: "priority",
              providerInstanceId: "pool-a",
            }),
            run("run-b", { status: "running" }),
          ],
          threads: [
            {
              threadId: "other",
              recentRuns: [
                run("run-c", {
                  driverKind: "codex",
                  executedModel: "engine-a",
                  model: "requested",
                  effectiveServiceTier: "flex",
                  providerInstanceId: "opaque",
                  usage: { inputTokens: 12 },
                }),
                run("run-d", {
                  driverKind: "codex",
                  effectiveServiceTier: "fast",
                  providerInstanceId: "pool-b",
                }),
                run("invalid id"),
              ],
            },
          ],
        },
      }),
      [`${CFG}catalog.local.yaml`]: CATALOG,
      [`${CFG}plans/work.threads.json`]: JSON.stringify(plan("orchestrator", "t3")),
      [`${CFG}assets.yaml`]: ENABLED + "providers: [{id: pool-a}, {id: pool-b}]\n",
    },
  },
  [{ args: T3 }, { args: T3 }],
);

parity(
  {
    name: "bulk T3 omits the tier thread for an ID containing a slash",
    files: {
      "work/export.json": JSON.stringify({
        recentRuns: [run("run-a", { threadId: "a/b", serviceTier: "fast" })],
      }),
    },
  },
  [{ args: T3 }],
);

parity(
  {
    name: "bulk T3 handles an empty export with a UTF-8 BOM",
    files: { "work/export.json": '\uFEFF{"recentRuns":[]}' },
  },
  [{ args: T3 }],
);

parity(
  {
    name: "checkout policy can disable usage before reading the source",
    files: { "work/AGENTS.md": '## Orchestration\n- Ledger: {"usage_enabled": false}\n' },
  },
  [{ args: T3 }],
);

parity(
  {
    name: "checkout row cap persists across invocations",
    files: { "work/AGENTS.md": '## Orchestration\n- Ledger: {"usage_max_rows": 1}\n' },
  },
  [{ args: [...MANUAL, "--run-id", "one"] }, { args: [...MANUAL, "--run-id", "two"], exit: 1 }],
);

parity(
  {
    name: "user source and row limits preserve duplicates in archives",
    files: {
      [`${CFG}assets.yaml`]: ENABLED + "    usage_source_bytes: 8\n    usage_max_rows: 1\n",
      "work/export.json": '{"recentRuns":[]}',
    },
  },
  [
    { args: [...T3, "--run-id", "one", "--role", "orchestrator"], exit: 1 },
    { args: [...MANUAL, "--run-id", "one"] },
    { args: [...MANUAL, "--run-id", "one"], archive: true },
    { args: [...MANUAL, "--run-id", "two"], exit: 1 },
  ],
);

parity(
  {
    name: "old-layout input retains the read-only history recovery command",
    files: {
      [`${CFG}assets.yaml`]: ENABLED + "    layout: split\n    retention_enabled: true\n",
      "work/old ledger": '{"event":"usage","run_key":"old"}\n',
    },
  },
  [
    {
      args: [
        "--from",
        "codex",
        "--role",
        "orchestrator",
        "--run-id",
        "one",
        "--input",
        "old ledger",
      ],
      exit: 1,
    },
  ],
);

const single = (id: string) => [...MANUAL, "--run-id", id];
const large = '{"event":"complete","padding":"' + "x".repeat(180) + '"}\n';
parity(
  {
    name: "single capture checks large active and archived ledgers and explicit single layout",
    files: {
      [LEDGER]: large.repeat(5500),
      [`${CFG}assets.yaml`]: ENABLED + "    layout: single\n",
    },
  },
  [{ args: single("a") }, { args: single("a"), archive: true }, { args: single("b") }],
);

parity(
  {
    name: "the default cap counts usage across archives and active rows before admitting a new key",
    files: {
      [LEDGER]: recorded(5000),
      [LEDGER + ".archive-0000000000000001"]: recorded(4999),
    },
  },
  [{ args: single("a") }, { args: single("a") }, { args: single("b"), exit: 1 }],
);

parity(
  {
    name: "T3 bulk stops counting at the first excess new run and commits the prefix",
    files: {
      [`${CFG}assets.yaml`]: ENABLED + "    usage_max_rows: 1\n",
      "work/export.json": JSON.stringify({
        recentRuns: [run("a"), run("a"), run("bad id"), run("b"), run("another bad id")],
      }),
    },
  },
  [
    { args: T3, exit: 1 },
    { args: T3, exit: 1 },
  ],
);

parity(
  {
    name: "bulk source errors prepare the ledger directory without writing a row",
    files: {
      "work/AGENTS.md": '## Orchestration\n- Ledger: {"usage_source_bytes": 8}\n',
      "work/export.json": '{"recentRuns":[]}',
    },
  },
  [T3, ["--from", "claude"], ["--from", "codex", "--sessions", "absent"]].map((args, i) => ({
    directory: `new-${i}`,
    args: [...args, "--ledger", `new-${i}/events`],
    exit: 1,
  })),
);

const oneT3 = (id: string) => [...T3, "--run-id", id, "--role", "implementer"];
parity(
  {
    name: "single T3 requires one terminal run with the exact opaque ID",
    files: {
      "work/export.json": JSON.stringify({
        structuredContent: {
          threads: [
            {
              threadId: "worker",
              recentRuns: [
                run("x%41", {
                  usage: { inputTokens: 8 },
                  effectiveServiceTier: "fast",
                  executedModel: "engine-a",
                }),
                run("xA"),
                run("busy", { status: "running" }),
                run("repeat"),
                run("repeat"),
              ],
            },
          ],
        },
      }),
    },
  },
  [
    { args: oneT3("x%41") },
    { args: oneT3("xA") },
    ...["busy", "repeat", "absent"].map((id) => ({ args: oneT3(id), exit: 1 })),
  ],
);

for (const field of [
  "x",
  '{"usage_max_rows":0}',
  '{"usage_enabled":1}',
  '{"usage_source_bytes":1.0}',
]) {
  parity(
    {
      name: `invalid checkout Ledger field ${field} stops before reading the source`,
      files: { "work/AGENTS.md": `## Orchestration\n- Ledger: ${field}\n` },
    },
    [{ args: T3, exit: 1 }],
  );
}
parity(
  {
    name: "reporting preferences and checkout policy leave usage capture enabled",
    files: {
      [`${CFG}assets.yaml`]:
        ENABLED +
        "    retention_enabled: false\n    daily_timezone: local\n    daily_min_ratio: 0.5\n    friction_default_severity: P2\n",
      "work/AGENTS.md": '## Orchestration\n- Ledger: {"daily_min_ratio":0.25,"usage_max_rows":1}\n',
    },
  },
  [{ args: single("first") }, { args: single("second"), exit: 1 }],
);

parity(
  {
    name: "single T3 context uses the recorded window before the explicit catalog",
    files: {
      "work/catalog.yaml": CATALOG,
      "work/export.json": JSON.stringify({
        recentRuns: [
          {
            runId: "recorded",
            status: "completed",
            executedModel: "engine-a",
            usage: { contextWindow: 800, contextInputTokens: 300 },
          },
        ],
      }),
    },
  },
  [
    {
      args: [...T3, "--run-id", "recorded", "--role", "orchestrator", "--catalog", "catalog.yaml"],
    },
  ],
);

const tiers = ["ultrafast", "Priority", "FAST", "STANDARD", "another.tier"];
parity(
  {
    name: "T3 service tiers with multiple plan threads and an opaque provider",
    files: {
      "work/export.json": JSON.stringify({
        threads: tiers.map((tier) => ({
          threadId: `worker-${tier}`,
          recentRuns: [
            run(`run-${tier}`, {
              providerInstanceId: "opaque-instance",
              effectiveServiceTier: tier,
              driverKind: "codex",
              executedModel: "gpt-6.2-sol",
            }),
          ],
        })),
      }),
      [`${CFG}plans/work.threads.json`]: JSON.stringify({
        repo: "project",
        threads: tiers.slice(0, -1).map((tier) => ({
          id: `worker-${tier}`,
          role: "implementer",
          ref: "#42",
          state: tier === "FAST" ? "closed" : "running",
        })),
      }),
    },
  },
  [{ args: T3 }],
);

for (const zone of ["local", "UTC", "Europe/Paris", 42]) {
  parity(
    {
      name: `checkout daily_timezone ${zone} preserves validation and the row cap`,
      files: {
        "work/AGENTS.md": `## Orchestration\n- Ledger: {"daily_timezone":${JSON.stringify(zone)},"usage_max_rows":1}\n`,
      },
    },
    [
      { args: single("one"), exit: zone === 42 ? 1 : 0 },
      { args: single("two"), exit: 1 },
    ],
  );
}

for (const threshold of [0, 2097152, 4194304]) {
  parity(
    {
      name: `single stream with explicit storage and session settings, rotate_bytes ${threshold}`,
      files: {
        [`${CFG}assets.yaml`]:
          ENABLED +
          `    rotate_bytes: ${threshold}
    usage_rotate_bytes: 128
    optimistic_attempts: 3
    retention_enabled: true
    retention_days: 7
    usage_live_seconds: 300
    index: true
    index_timeout_ms: 5000
    index_retry_min_us: 50
    index_retry_max_us: 500
    index_rebuild_attempts: 2
`,
        "work/export.json": JSON.stringify({ recentRuns: [run("first"), run("next")] }),
      },
    },
    [{ args: T3 }, { args: single("manual") }],
  );
}

parity(
  {
    name: "single capture skips unrelated malformed rows and escaped invalid JSON on replay",
    files: {
      [LEDGER]: '{bad}\n{"event":"usage","run_key":"\\u0041",NaN}\n',
      [LEDGER + ".archive-0000000000000001"]: "",
    },
  },
  [{ args: single("first") }, { args: single("first") }],
);

parity(
  {
    name: "bulk counts unterminated archive tails and Python floats but skips damaged rows",
    files: {
      [`${CFG}assets.yaml`]: ENABLED + "    usage_max_rows: 4\n",
      [LEDGER]: 'false\n{bad}\n{"event":"usage","x":NaN}\n{"event":"usage","n":-Infinity}\n',
      [LEDGER + ".archive-0000000000000001"]: 'null\r{"event":"usage","x":Infinity}',
      [LEDGER + ".archive-0000000000000002"]: '{"event":"usage",',
      "work/export.json": JSON.stringify({ recentRuns: [run("first"), run("next")] }),
    },
  },
  [
    { args: T3, exit: 1 },
    { args: T3, exit: 1 },
  ],
);
