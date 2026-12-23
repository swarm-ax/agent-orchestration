import { runCases, tick, type Case } from "./harness.process.test.ts";

// The recovery blocks of a batch tick: one block per claim, at most ten owners and blocks, and the
// claim state that keeps them quiet for the day. Each case runs the real orch.py beside the port.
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

function run(
  name: string,
  plans: Record<string, string>,
  threads: Thread[],
  extra: Partial<Case> = {},
  listing?: Record<string, unknown>,
  state?: string,
): Case {
  const home = Object.fromEntries(
    Object.entries(plans).map(([slug, text]) => [`plans/${slug}.md`, text]),
  );
  if (state !== undefined) home["plans/.conversations.tick.json"] = state;
  return tick(name, ["--snapshot", "s.json", ...NOW], {
    files: { "s.json": JSON.stringify({ threads, ...(listing ? { listing } : {}) }) },
    home,
    mutates: true,
    ...extra,
  });
}

const one = (rows: string[], owner: string | null = "owner-1") => ({ p: plan(owner, rows) });
const outcomes = ["failed", "interrupted", "cancelled", "completed", "unknown", "quota"];
const claimed = (key: string, day: string): string =>
  JSON.stringify({ days: { [key]: day }, observed_at: "x", alerts: [] });
const KEY = '["owner-1", "t-1"]';
const open = { coverage: "open", harness: "t3" };

const cases: Case[] = [
  ...outcomes.map((outcome) =>
    run(`a ${outcome} alert`, one([row("a-1", "t-1")]), [thread("t-1", outcome)]),
  ),
  ...["cancelled", "failed", "completed"].map((outcome) =>
    run(`an ownerless ${outcome} alert`, one([row("a-1", "t-1")], null), [thread("t-1", outcome)]),
  ),
  run("a quota alert with a reset", one([row("a-1", "t-1")]), [
    thread("t-1", "quota", { reset_at: "2026-03-05T01:02:03.5+02:00" }),
  ]),
  run("a quota alert with a naive reset", one([row("a-1", "t-1")]), [
    thread("t-1", "failed", { reset_at: "2026-03-05T01:02:03Z" }),
  ]),
  run("no thread", one([row("a-1")]), []),
  run("not open", one([row("a-1", "t-1", '{"t-1": "t3"}')]), [], {}, open),
  run("assigned harness in the state", one([row("a-1", "t-1", '{"t-1": "t3"}')]), [
    thread("t-1", "failed"),
  ]),
  run("two items of one thread", one([row("a-1", "t-1"), row("a-2", "t-1")]), [
    thread("t-1", "failed"),
  ]),
  run("more assignments than the cap", one(ids(12).map((at) => row(`a-${at}`, "t-1"))), [
    thread("t-1", "failed"),
  ]),
  run(
    "more blocks than the cap",
    one(ids(12).map((at) => row(`a-${at}`, `t-${at}`))),
    ids(12).map((at) => thread(`t-${at}`, "completed")),
  ),
  run(
    "more owners than the cap",
    Object.fromEntries(ids(12).map((at) => [`p${at}`, plan(`owner-${at}`, [row("a-1")])])),
    [],
  ),
  run(
    "claimed today",
    one([row("a-1", "t-1")]),
    [thread("t-1", "failed")],
    {},
    undefined,
    claimed(KEY, "2026-03-04"),
  ),
  run(
    "claimed yesterday",
    one([row("a-1", "t-1")]),
    [thread("t-1", "failed")],
    {},
    undefined,
    claimed(KEY, "2026-03-03"),
  ),
  run(
    "a claimed block among new ones",
    one([row("a-1", "t-1"), row("a-2", "t-2")]),
    [thread("t-1", "failed"), thread("t-2", "completed")],
    {},
    undefined,
    claimed(KEY, "2026-03-04"),
  ),
  run("shell characters", one([row("a-1", "it's-1")], "own'er$1"), [thread("it's-1", "completed")]),
  run(
    "a command longer than a line",
    { ["p".repeat(180)]: plan("owner-1", [row("a".repeat(150), "t-1")]) },
    [thread("t-1", "failed")],
  ),
  run("a stalled and an unobserved thread", one([row("a-1", "t-1"), row("a-2", "t-2")]), [
    thread("t-1", "unknown"),
  ]),
  run(
    "codex recovery",
    one([row("a-1", "t-1")]),
    [thread("t-1", "unknown")],
    { defers: true },
    {
      harness: "codex",
    },
  ),
  run(
    "the owner's own finished thread",
    one([row("a-1", "owner-1")]),
    [thread("owner-1", "completed")],
    { defers: true },
  ),
  run(
    "a non-ASCII plan slug with an alert",
    { ["caf\u00e9"]: plan("owner-1", [row("a-1", "t-1")]) },
    [thread("t-1", "failed")],
    { defers: true },
  ),
];

await runCases(cases);
