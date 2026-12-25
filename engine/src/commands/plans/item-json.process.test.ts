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
// Tags in another order than the threads, one that is not a harness tag, one for no thread of the row.
const TAGS = '{"7": "codex", "t-2": "claude", "t-1": "Bad Tag", "t-9": "x"}';
const withTags = (threadsCell: string, tags: string, decisions?: string): string =>
  plan(
    [
      `| a | First | pending | #1 | no | ${threadsCell} |  |  |  | ${tags} |${decisions === undefined ? "" : ` ${decisions} |`}`,
      `| b | Second | pending | #1 | no |  |  |  |  |  |${decisions === undefined ? "" : "  |"}`,
    ],
    ["Owner thread: t-1"],
    `${HEAD} Thread harnesses |${decisions === undefined ? "" : " Decisions |"}`,
    `${SEP} --- |${decisions === undefined ? "" : " --- |"}`,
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
  // --- no change: the row is read, unlocked, and nothing is written ---
  one("read a row", ["a"], base),
  one("read an in-progress row without threads", ["c"], base),
  one("read a row's threads", ["a"], withThreads),
  one("read a row's decisions", ["a"], withDecisions(DEC)),
  one("read a row by title", ["First"], base),
  one("read a blocked row", ["a"], plan([row("a", "A", "blocked")])),
  one("read a done row", ["a"], plan([row("a", "A", "done")])),
  one("read without an Owner thread", ["a"], plan([row("a", "A")], ["Phase: x"])),
  one("read an ambiguous ID", ["a"], plan([row("a", "A"), row("a", "B")])),
  one(
    "read a closed plan defers",
    ["a"],
    plan([row("a", "A")], ["<!-- orch:closed 2026-01-01T00:00:00+00:00 -->"]),
    { defers: true, reason: "item --json reads" },
  ),
  one("read a missing row", ["zz"], base),
  one("read a missing generated row", ["i-0123abcd"], base),
  one("read a missing title", ["Brand new"], base),
  one("read beside a short row defers", ["a"], plan([row("a", "A"), "| b | B |"]), {
    defers: true,
    reason: "item --json reads",
  }),
  one("read a row whose ID the port does not model defers", ["_a"], plan([row("_a", "A")]), {
    defers: true,
    reason: "item ID",
  }),
  one("read under a non-UTF-8 Python output defers", ["a"], base, {
    defers: true,
    env: { PYTHONIOENCODING: "latin-1" },
  }),
  one("read a non-ASCII row in a Latin-1 locale defers", ["a"], plan([row("a", "Señal")]), {
    defers: true,
    env: { LC_ALL: "en_US.ISO-8859-1" },
  }),
  one("read a row's thread harnesses", ["a"], withTags("t-1, t-2, 7", TAGS)),
  one("read an empty thread harnesses cell", ["a"], withTags("t-1", "")),
  // A list is no map of tags, though its indexes name a thread here.
  one("read thread harnesses that are not an object", ["a"], withTags("0", '["codex"]')),
  one("read thread harnesses and decisions", ["a"], withTags("t-1, 7", TAGS, DEC)),
  one("read thread harnesses without threads", ["a"], withTags("", TAGS)),
  one("read an unreadable thread harnesses cell defers", ["a"], withTags("t-1", "{bad"), {
    defers: true,
    reason: "invalid Thread harnesses",
  }),
  one("a missing row", ["zz", "--note", "x"], base),
  one("a blocked state outside a checkout", ["a", "--state", "blocked"], base),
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
