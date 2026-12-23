import { type Case, HEAD, NOW, plan, row, runCases, SEP } from "./item-harness.process.test.ts";

// Differential parity for `item <plan> <id> --json` on the write path (see item-harness.process.test.ts).
const one = (name: string, args: string[], files: string, extra: Partial<Case> = {}): Case => ({
  name: `json ${name}`,
  args: ["p.md", ...args, "--json", ...NOW],
  files: { "p.md": files },
  ...extra,
});
const base = plan([
  row("a", "First"),
  row("b", "Second", "pending", "no", "a"),
  row("c", "Running", "in progress"),
]);
const threads = `| t-1, t-2 |`;
const withThreads = plan([
  `| a | First | pending | #1 | no | ${threads.slice(2, -2)} |  |  |  |`,
  row("b", "Second"),
]);
const DEC =
  '[{"at": "2026-01-01T00:00:00+00:00", "text": "Use plan B", "source": null}, {"at": "2026-01-02T00:00:00+00:00", "text": "Ship it", "source": "t-9", "question": "Which?"}]';
const withDecisions = (cell: string, name = "Decisions"): string =>
  plan(
    [
      `| a | First | pending | #1 | no |  |  |  |  | ${cell} |`,
      "| b | Second | pending | #1 | no |  |  |  |  |  |",
    ],
    ["Owner thread: t-1"],
    `${HEAD} ${name} |`,
    `${SEP} --- |`,
  );
const cases: Case[] = [
  one("state change", ["a", "--state", "done"], base),
  one("note change", ["a", "--note", "hello"], base),
  one("in progress without threads", ["a", "--state", "in progress"], base),
  one("in progress with threads", ["a", "--state", "running"], withThreads),
  one("threads are listed", ["a", "--note", "x"], withThreads),
  one("--after", ["b", "--after", "c"], base),
  one("no Owner thread field", ["a", "--note", "x"], plan([row("a", "A")], ["Phase: x"])),
  one("--new adds a row", ["Brand new", "--new"], base),
  one("--new on an existing row", ["a", "--new"], base),
  one("title as selector", ["First", "--note", "n"], base),
  one("decisions are listed", ["a", "--note", "x"], withDecisions(DEC)),
  one("decisions with a state change", ["a", "--state", "done"], withDecisions(DEC)),
  one("empty decisions cell", ["a", "--note", "x"], withDecisions("")),
  one("unknown state is refused as text", ["a", "--state", "nonsense"], base),
  one(
    "ambiguous ID is refused as text",
    ["a", "--note", "x"],
    plan([row("a", "A"), row("a", "B")]),
  ),
  one(
    "closed plan is refused as text",
    ["a", "--note", "x"],
    plan([row("a", "A")], ["<!-- orch:closed 2026-01-01T00:00:00+00:00 -->"]),
  ),
  one("--after an unknown ID is refused as text", ["a", "--after", "zz"], base),
  one("--after a cycle is refused as text", ["a", "--after", "b"], base),
  one("multi-line note is refused as text", ["a", "--note", "x\ny"], base),
  one("blank title is refused as text", ["  ", "--note", "x"], base),
  one("long title is cut in the page", ["a", "--note", "x"], plan([row("a", "word ".repeat(60))])),
  one("no changes defers", ["a"], base, { defers: true }),
  one("missing row defers", ["zz", "--note", "x"], base, { defers: true }),
  one("blocked state defers", ["a", "--state", "blocked"], base, { defers: true }),
  one(
    "non-canonical decisions defer",
    ["a", "--note", "x"],
    withDecisions(DEC.replace('"source": null', '"source": null,  "extra": 1')),
    { defers: true },
  ),
  one(
    "decisions in another key order defer",
    ["a", "--note", "x"],
    withDecisions('[{"text": "t", "at": "2026-01-01T00:00:00+00:00", "source": null}]'),
    { defers: true },
  ),
  one(
    "thread harnesses column defers",
    ["a", "--note", "x"],
    withDecisions("t-1", "Thread harnesses"),
    { defers: true },
  ),
];

await runCases(cases);
