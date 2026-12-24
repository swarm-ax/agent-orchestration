import { board, runCases, tick, type Case } from "./harness.process.test.ts";

// The batch tick reads its plans with the board's reader (`openPlans`), as Python reads both
// with `_read_plan`: the plans the supervision reader could not take in full now answer as the
// oracle does, and what the reader still cannot model defers before any write. The board keeps
// its own deferrals for the same plans.
const NOW = ["--now", "2026-03-04T05:06:07Z"];
const rule = (columns: number): string => "|" + " --- |".repeat(columns);
const table = (head: string[], rows: string[][]): string[] => [
  `| ${head.join(" | ")} |`,
  rule(head.length),
  ...rows.map((cells) => `| ${cells.join(" | ")} |`),
];
const HEAD = ["ID", "Item", "State", "PR / issue", "Needs owner", "Threads", "Thread harnesses"];
const item = (id: string, ref = "", threads = "t-1", harnesses = ""): string[] => [
  id,
  `${id} title`,
  "in progress",
  ref,
  "no",
  threads,
  harnesses,
];
const plan = (rows: string[][], lead: string[] = [], head = HEAD): string =>
  [
    "# plan",
    "",
    "## Current state",
    ...lead,
    "",
    "- Owner thread: owner-1",
    "",
    "### Items",
    ...table(head, rows),
    "",
  ].join("\n");
const paused = (records: Record<string, string>): string =>
  `<!-- orch:paused ${JSON.stringify(records)} -->`;
const threads = (...ids: string[]): string =>
  JSON.stringify({
    threads: ids.map((id) => ({
      id,
      status: "running",
      last_run_outcome: "unknown",
      last_activity_at: "2026-03-04T05:00:00Z",
    })),
  });
const host = (plans: Record<string, string>, extra: Partial<Case> = {}): Partial<Case> => ({
  files: { "s.json": threads("t-1", "t-2") },
  home: Object.fromEntries(Object.entries(plans).map(([name, text]) => [`plans/${name}`, text])),
  homeDirs: ["plans"],
  mutates: true,
  ...extra,
});
const run = (name: string, extra: Partial<Case>): Case =>
  tick(name, ["--snapshot", "s.json", ...NOW], extra);
const defers = (name: string, plans: Record<string, string>, reason: string): Case =>
  run(name, host(plans, { mutates: false, defers: true, reason }));
const boardDefers = (name: string, text: string, reason: string): Case =>
  board(name, [], { home: { "plans/p.md": text }, homeDirs: ["plans"], defers: true, reason });

const outside = [
  "# plan",
  "",
  "### Items",
  ...table(HEAD, [item("a-1")]),
  "",
  "## Current state",
  "",
  "- Owner thread: owner-1",
  "",
].join("\n");
const urlRef = plan([item("a-1", "https://example.com/r/1")]);
const decisions = plan([[...item("a-1"), '[{"question": "q"}]']], [], [...HEAD, "Decisions"]);
const week = plan([[...item("a-1"), "2026-W10"]], [], [...HEAD, "Updated"]);
const refHold = plan([item("a-1", "#12"), item("a-2", "", "t-2")], [paused({ "ref #12": "x" })]);

const cases: Case[] = [
  run(
    "a plan whose Items table is outside Current state",
    host({ "o.md": outside, "p.md": plan([item("a-1")]) }),
  ),
  run(
    "a plan that names the items marker in prose",
    host({ "p.md": plan([item("a-1")], ["Wrap the table in <!-- orch:items:start --> markers."]) }),
  ),
  run("a plan that is a link to a file outside the folder", {
    ...host({}),
    home: { "plans/p.md": plan([item("a-1")]), "elsewhere.md": plan([item("b-1", "", "t-2")]) },
    homeLinks: { "plans/q.md": "../elsewhere.md" },
  }),
  run("a plan with a URL ref", host({ "p.md": urlRef })),
  run("a plan with recorded decisions", host({ "p.md": decisions })),
  run("a plan with a week date", host({ "p.md": week })),
  run("a ref hold over a PR cell", host({ "p.md": refHold })),
  run(
    "an item hold and a plan hold",
    host({
      "p.md": plan([item("a-1"), item("a-2", "", "t-2")], [paused({ "item a-2": "x" })]),
      "q.md": plan([item("b-1")], [paused({ plan: "x" })]),
    }),
  ),
  run(
    "thread harnesses that are not all tags",
    host({ "p.md": plan([item("a-1", "", "t-1, t-2", '{"t-1": "t3", "t-2": 5}')]) }),
  ),
  run(
    "a plan hold beside an item hold",
    host({
      "p.md": plan([item("a-1"), item("a-2", "", "t-2")], [paused({ plan: "x", "item a-2": "y" })]),
    }),
  ),
  run(
    "a state the board cannot fold",
    host({ "p.md": plan([["a-1", "t", "Straße", "", "no", "t-1", ""], item("a-2", "", "t-2")]) }),
  ),
  run(
    "repeated item IDs with two refs and no pause record",
    host({ "p.md": plan([item("a-1", "#3"), item("a-1", "a-2", "t-2"), item("a-2", "", "t-2")]) }),
  ),
  run(
    "an item whose Needs owner cell is neither answer",
    host({
      "p.md": plan([["a-1", "t", "in progress", "", "maybe", "t-1", ""], item("a-2", "", "t-2")]),
    }),
  ),
  defers(
    "an empty thread ID in a supervised item",
    { "p.md": plan([item("a-1", "", "t-1,,t-2")]) },
    "an empty thread ID needs Python",
  ),
  run(
    "an empty thread ID in an item the owner holds",
    host({
      "p.md": plan([["a-1", "t", "in progress", "", "yes: pick", "t-1,,t-2", ""], item("a-2")]),
    }),
  ),
  run(
    "a pause record beside an item ID the board would not take",
    host({ "p.md": plan([item("#1"), item("a-2", "", "t-2")], [paused({ "item a-2": "x" })]) }),
  ),
  defers(
    "a malformed pause record",
    { "p.md": plan([item("a-1")], [paused({ plan: "x" }).replace('"x"', "5")]) },
    "pause state needs Python",
  ),
  run(
    "a pause record over repeated item IDs with one ref",
    host({
      "p.md": plan(
        [item("a-1", "#3"), item("a-1", "#3", "t-2"), item("a-2", "", "t-2")],
        [paused({ "item a-1": "x", "ref #3": "y" })],
      ),
    }),
  ),
  defers(
    "a pause record over repeated item IDs with two refs",
    {
      "p.md": plan(
        [item("a-1", "#3"), item("a-1", "a-2", "t-2"), item("a-2", "", "t-2")],
        [paused({ "item a-1": "x" })],
      ),
    },
    "pause records over repeated item IDs need Python",
  ),
  defers(
    "a harness cell Python reads with a number in it",
    { "p.md": plan([item("a-1", "", "t-1, t-2", '{"t-1": NaN, "t-2": "t3"}')]) },
    "harness cell needs Python",
  ),
  board("board over a harness cell Python reads with a number in it", [], {
    home: { "plans/p.md": plan([item("a-1", "", "t-1", '{"t-1": NaN, "t-2": "t3"}')]) },
    homeDirs: ["plans"],
  }),
  board("board over a URL ref", [], { home: { "plans/p.md": urlRef }, homeDirs: ["plans"] }),
  board("board over recorded decisions", [], {
    home: { "plans/p.md": decisions },
    homeDirs: ["plans"],
  }),
  boardDefers("board over a week date", week, "week date needs Python"),
  board("board over a pause record", [], { home: { "plans/p.md": refHold }, homeDirs: ["plans"] }),
];

await runCases(cases);
