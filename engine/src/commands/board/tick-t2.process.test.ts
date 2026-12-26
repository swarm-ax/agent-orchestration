import { runCases, tick, type Case } from "./harness.process.test.ts";

// T2 differential tests against the real orch.py:
// 1. Argument refusals on a real host (assets.yaml, plans, ledger, non-overriding policy).
// 2. `--full` (uncapped owners, blocks, assignments, commands, and unobserved IDs).
// 3. Codex recovery steps (`alert.harness === "codex"` for stalled, quota, failed, and others).
const NOW = ["--now", "2026-03-04T05:06:07Z"];
const OLD = "2026-03-04T01:00:00Z";
const header = "| ID | Item | State | Needs owner | Threads | Thread harnesses |";
const rule = "| --- | --- | --- | --- | --- | --- |";
const row = (id: string, threads = "", harnesses = ""): string =>
  `| ${id} | ${id} title | in progress | no | ${threads} | ${harnesses} |`;
const plan = (owner: string | null, rows: string[]): string =>
  [
    "# plan",
    "",
    "## Current state",
    "",
    ...(owner === null ? [] : [`- Owner thread: ${owner}`, ""]),
    "### Items",
    header,
    rule,
    ...rows,
    "",
  ].join("\n");
type Thread = Record<string, unknown>;
const thread = (id: string, outcome: string, extra: Thread = {}): Thread => ({
  id,
  status: "idle",
  last_run_outcome: outcome,
  last_activity_at: OLD,
  ...extra,
});
const ids = (count: number): number[] => Array.from({ length: count }, (_, at) => at);

const REAL_HOME: Record<string, string> = {
  "assets.yaml": "preferences:\n  board:\n    nudge_timezone: UTC\n",
  "plans/p.md": plan("owner-1", [row("a-1", "t-1")]),
  "ledger.jsonl": '{"event": "usage", "ts": "2026-03-04T00:00:00Z"}\n',
};
const POLICY = ".agents/orchestration.md";
const LONG_TID = "codex-thread-0123456789abcdef0123456789abcdef";

function batch(
  name: string,
  args: string[],
  plans: Record<string, string>,
  threads: Thread[],
  listing?: Record<string, unknown>,
  extra: Partial<Case> = {},
): Case {
  const home = Object.fromEntries(
    Object.entries(plans).map(([slug, text]) => [`plans/${slug}.md`, text]),
  );
  return tick(name, [...args, "--snapshot", "s.json", ...NOW], {
    files: { "s.json": JSON.stringify({ threads, ...(listing ? { listing } : {}) }) },
    home,
    mutates: true,
    ...extra,
  });
}

const one = (rows: string[], owner: string | null = "owner-1") => ({ p: plan(owner, rows) });

const cases: Case[] = [
  // 1. Argument refusals on a real host (assets, plans, ledger, benign policy).
  tick("bare tick on a real host", [], {
    home: REAL_HOME,
    files: { [POLICY]: "# Policy\n" },
  }),
  tick("mine alone on a real host", ["--mine", "owner-1"], {
    home: REAL_HOME,
    files: { [POLICY]: "# Policy\n" },
  }),
  tick("invalid mine on a real host", ["--mine", "bad/id"], {
    home: REAL_HOME,
  }),
  tick("managed alone on a real host", ["--managed"], {
    home: REAL_HOME,
  }),
  tick("plans-dir alone on a real host", ["--plans-dir", "plans"], {
    home: REAL_HOME,
  }),
  tick("two positionals on a real host", ["a.threads.json", "b.threads.json"], {
    home: REAL_HOME,
  }),
  tick("full alone on a real host", ["--full"], {
    home: REAL_HOME,
  }),
  tick("bare tick defers when board.thread_id_max_chars is custom", [], {
    home: {
      ...REAL_HOME,
      "assets.yaml": "preferences:\n  board:\n    thread_id_max_chars: 10\n",
    },
    defers: true,
  }),
  tick("invalid mine defers when repo policy overrides Tick", ["--mine", "bad/id"], {
    home: REAL_HOME,
    files: { [POLICY]: "# Policy\n\n- Tick: stall_minutes: 30\n" },
    defers: true,
  }),

  // 2. `--full`: uncapped assignments, blocks, owners, commands, and unobserved IDs.
  batch(
    "full uncapped assignments on failed thread",
    ["--full"],
    one(ids(12).map((at) => row(`a-${at}`, "t-1"))),
    [thread("t-1", "failed")],
  ),
  batch(
    "full uncapped blocks for one owner",
    ["--full"],
    one(ids(12).map((at) => row(`a-${at}`, `t-${at}`))),
    ids(12).map((at) => thread(`t-${at}`, "completed")),
  ),
  batch(
    "full uncapped owners",
    ["--full"],
    Object.fromEntries(
      ids(12).map((at) => [`p-${at}`, plan(`owner-${at}`, [row("a-1", `t-${at}`)])]),
    ),
    ids(12).map((at) => thread(`t-${at}`, "completed")),
  ),
  batch(
    "full uncapped unobserved thread IDs",
    ["--full"],
    one(ids(12).map((at) => row(`a-${at}`, `unobserved-thread-identifier-${at}`))),
    [],
  ),

  // 3. Codex recovery steps (`alert.harness === "codex"`).
  batch("codex stalled short thread ID", [], one([row("a-1", "t-1")]), [thread("t-1", "unknown")], {
    harness: "codex",
  }),
  batch(
    "codex stalled long thread ID wraps without --full",
    [],
    one([row("a-1", LONG_TID)]),
    [thread(LONG_TID, "unknown")],
    { harness: "codex" },
  ),
  batch(
    "codex stalled long thread ID stays unwrapped with --full",
    ["--full"],
    one([row("a-1", LONG_TID)]),
    [thread(LONG_TID, "unknown")],
    { harness: "codex" },
  ),
  batch(
    "codex stalled thread ID needing shell quoting",
    [],
    one([row("a-1", "codex:t-1")]),
    [thread("codex:t-1", "unknown")],
    { harness: "codex" },
  ),
  batch("codex quota without reset", [], one([row("a-1", "t-1")]), [thread("t-1", "quota")], {
    harness: "codex",
  }),
  batch(
    "codex quota with reset",
    [],
    one([row("a-1", "t-1")]),
    [thread("t-1", "quota", { reset_at: "2026-03-05T01:02:03Z" })],
    { harness: "codex" },
  ),
  batch(
    "codex failed via thread harnesses column",
    [],
    one([row("a-1", "t-1", '{"t-1": "codex"}'), row("a-2", "t-1", '{"t-1": "codex"}')]),
    [thread("t-1", "failed")],
  ),
  batch(
    "codex failed with --full and > CAP assignments",
    ["--full"],
    one(ids(12).map((at) => row(`a-${at}`, "t-1", '{"t-1": "codex"}'))),
    [thread("t-1", "failed")],
  ),
  ...["cancelled", "completed"].map((outcome) =>
    batch(
      `codex ${outcome} uses standard steps`,
      [],
      one([row("a-1", "t-1", '{"t-1": "codex"}')]),
      [thread("t-1", outcome)],
    ),
  ),
];

void runCases(cases);
