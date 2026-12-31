// Ref lookup: one open question can reuse its own or a closed peer's latest
// answer before any ledger read, lock or write. Ambiguous targets continue.
// Explicit plan: use only the selected ID, even with no Ref. Never borrow by ID alone.
// Older decisions prefix the normal result once. Rejected, invalid and conflicting
// records continue silently. Neither route may leak a note on a downstream defer.
// Uncertain table boundaries, unsupported ranges and plan changes still defer cleanly.
// Inputs for the whole-command differential in reviewer-select.process.test.ts.
import type { Case } from "./reviewer-other-cases.test.ts";

const at = "2026-01-01T12:00:00Z";
const answer = { at, question: "Ship?", text: "yes", source: "another-thread" };
const history = JSON.stringify([answer]);
const closed = "<!-- orch:closed 2026-01-02 -->";
const head = `Owner thread: elsewhere
Repo: acme/orchard
## Current state
| ID | State | Ref | Needs owner | Threads | Decisions | Asked at | Rejected decisions |
`;
const row = (ref = "cut", decisions = history, owner = "yes: Ship?", state = "done") =>
  `| A | ${state} | ${ref} | ${owner} | unrelated | ${decisions} | ${at} | [] |\n`;
const args = ["--role", "reviewer", "--ref", "cut"];
const numbered = [...args.slice(0, -1), "https://github.com/acme/orchard/issues/7"];
const custom =
  "version: 1\nproviders:\n  - id: claude\n    status: ok\n  - id: codex\n    status: ok\npreferences:\n  board:\n    state_prefixes:\n      needs-owner: [decide]\n";
const peer = head + row("cut", "", "yes: Ship?");
const record = head + row();
const other = (text: string): Record<string, string | Uint8Array> => ({ "plans/q.md": text });
const marked = (marker: string) => head.replace("## Current state", "## Current state\n" + marker);
const old = marked(closed) + row("cut", history, "no");
const unicode = ["½", "ı", "ſ", "ẞ", "\u{10400}", "\u{1D400}"];

const labels: Case[] = [
  { name: "unsupported letters only in prose", plan: "\u{33479}\n" + peer },
  {
    name: "unsupported state in another row",
    plan: peer + row("other", history, "no", "needs owner\u{33479}").replace("| A |", "| B |"),
  },
  {
    name: "an unrelated legacy question",
    plan: record.replace("| ID |", "| Item |").replace("| cut |", "| other |"),
  },
  {
    name: "an unrelated configured range",
    assets: custom.replace("state_prefixes:\n      needs-owner: [decide]", "forge_batch_size: 2"),
    plan: peer + row("#6-8").replace("| A |", "| B |"),
  },

  {
    name: "the default state replaced by a configured prefix",
    assets: custom,
    plan: head + row("cut", history, "no", "needs owner"),
  },
  { name: "a dropped item without a request", plan: head + row("cut", history, "no", "dropped") },
  { name: "a request on an empty ref", plan: head + row("") },
  {
    name: "a second Items table ignored by Python",
    plan: peer + "\n" + record.slice(record.indexOf("| ID")),
  },

  { name: "a pending question without history", plan: peer },
  { name: "a question with empty history", plan: head + row("cut", "[]") },
  { name: "a different case in a local key", plan: head + row("Cut") },
  {
    name: "a match only in Threads",
    plan: record.replace("| cut |", "| other |").replace("unrelated", "cut"),
  },
  { name: "a malformed request", plan: head + row("cut", history, "yes:") },
  { name: "a longer state word", plan: head + row("cut", history, "no", "needs owner2") },
  { name: "a narrow row", plan: record.replace(" | [] |", " |") },
  { name: "an extra cell", plan: record.replace(" | [] |", " | [] | extra |") },
  { name: "an ID duplicated by a narrow row", plan: record + "| A |\n" },
  { name: "a fenced question", plan: "~~~\n" + record + "~~~\n" },
  {
    name: "a question after Current state",
    plan: record.replace("## Current state", "## Current state\n## Next"),
  },
  {
    name: "a log and a snapshot without a matching plan",
    plan: peer,
    home: { "plans/q.log.md": old, "plans/q.threads.json": record },
  },
  { name: "a closed question", plan: old.replace("| no |", "| yes: Ship? |") },
  { name: "two open candidates", plan: record, home: other(peer) },
  {
    name: "a legacy question without history",
    plan: peer.replace("| ID |", "| Item |"),
  },
  {
    name: "a legacy question with a duplicate short code",
    plan:
      head.replace("| ID | State", "| Item | What | State") +
      row().replace("| A |", "| A | first |") +
      row().replace("| A |", "| A | second |"),
  },
  {
    name: "multiple legacy questions with history",
    plan: record.replace("| ID |", "| Item |"),
    home: other(peer.replace("| ID |", "| Item |")),
  },
  {
    name: "a question with unrelated history",
    plan: peer,
    home: other(old.replace("| cut |", "| other |")),
  },
];

const misses: Case[] = [
  { name: "a different repository", plan: head + row("other/orchard#7") },
  {
    name: "a Markdown label hidden by its target",
    plan: head + row("[#7](https://github.com/acme/orchard/pull/8)"),
  },
  { name: "a range over the batch limit", plan: head + row("#1-101") },
  { name: "a reversed range", plan: head + row("#8-7") },
  { name: "an overlong number", plan: head + row("#00000000007") },
].map((spec): Case => ({ ...spec, args: numbered }));

const unicodeMisses = unicode.flatMap((ch): Case[] => {
  const label = `U+${ch.codePointAt(0)?.toString(16).toUpperCase().padStart(4, "0")}`;
  return [
    {
      name: `${label} in prose around a forge decision`,
      args: numbered,
      plan: `# Example ${ch}\n` + marked(`Excerpt: ${ch}`) + row("#7", "") + `\n${ch}\n`,
    },
    {
      name: `${label} in an opaque cell of a forge decision row`,
      args: numbered,
      plan: head.replace("| Threads |", "| Note |") + row("#7", "").replace("unrelated", ch),
    },
  ];
});

export const ownerAnswers: Case[] = [
  {
    name: "a canonical pull label absent from unsupported plans",
    args: [...args.slice(0, -1), "github.com/acme/orchard#7"],
    plan: "\u{33479}\n" + head + row("#7"),
  },
  ...labels.map((spec): Case => ({ ...spec, args })),
  ...misses,
  ...unicodeMisses,
  {
    name: "a bare number without a default repository",
    plan: head + row("#7"),
    args: [...args.slice(0, -1), "#7"],
  },
];
const hold = "owner answer:";
const note = "note: earlier decision";
const silent = "silent";
const local: Case[] = [
  {
    name: "an answer in a plan with unrelated Unicode prose",
    plan: "\u{33479}\n" + record,
    expected: hold,
  },

  {
    name: "a configured state with history",
    assets: custom,
    plan: head + row("cut", history, "no", "Decide: now"),
    expected: note,
  },
  {
    name: "no thread owner and unrelated thread metadata",
    plan: record.replace("Owner thread: elsewhere", ""),
    home: { "plans/p.threads.json": "not JSON" },
    expected: hold,
  },
  {
    name: "an escaped pipe in a question",
    plan: record.replaceAll("Ship?", "Ship\\|wait?"),
    expected: hold,
  },

  { name: "a fresh answer at the request time", plan: record, expected: hold },
  { name: "a closed plan with the answer", plan: peer, home: other(old), expected: hold },
  {
    name: "a different ID",
    plan: peer,
    home: other(old.replace("| A |", "| B |")),
    expected: note,
  },
  {
    name: "a different question",
    plan: record.replace("yes: Ship?", "yes: ship?"),
    expected: note,
  },
  { name: "a later request", plan: record.replace("| " + at, "| 2026-01-02"), expected: note },
  { name: "a malformed request time", plan: record.replace("| " + at, "| bad"), expected: hold },
  { name: "a malformed decision", plan: head + row("cut", "[bad"), expected: silent },
  { name: "a malformed rejection", plan: record.replace("[]", "{}"), expected: silent },
  {
    name: "an invalid entry invalidates the entire list",
    plan: head + row("cut", JSON.stringify([answer, { ...answer, source: 1 }])),
    expected: silent,
  },
  {
    name: "a matching latest tie",
    plan: head + row("cut", JSON.stringify([answer, answer])),
    expected: hold,
  },
  {
    name: "a rejected answer",
    plan: record.replace(
      "[]",
      '["c5e40b8055888a7b2915b585e920b9045f9e3e834f92e779f63141159c404ca1"]',
    ),
    expected: silent,
  },
  { name: "an unrelated rejection", plan: record.replace("[]", '["other"]'), expected: hold },
  { name: "a bad timestamp", plan: record.replace(at, "bad"), expected: silent },
  {
    name: "conflicting latest answers",
    plan: head + row("cut", JSON.stringify([answer, { ...answer, text: "no" }])),
    expected: silent,
  },
  {
    name: "a state alone with history",
    plan: head + row("cut", history, "no", "needs owner: now"),
    expected: note,
  },
  {
    name: "an invalid owner with needs-owner state",
    plan: head + row("cut", history, "yes", "owner decision"),
    expected: note,
  },
  { name: "an almost closed plan", plan: marked(closed + " ") + row(), expected: hold },
];
const matches: Case[] = [
  {
    name: "a forge answer alongside Unicode in prose, notes, and decision text",
    args: numbered,
    plan:
      `Excerpt: ${unicode.join("")}\n` +
      head.replace("| Threads |", "| Note |") +
      row("#7", JSON.stringify([{ ...answer, text: unicode.join("") }])).replace(
        "unrelated",
        unicode.join(""),
      ),
    expected: hold,
  },
  ...local.map((spec): Case => ({ ...spec, args })),
  ...[
    "#1-100",
    "ACME/orchard#0007",
    "[#8](https://github.com/acme/orchard/issues/7)",
    "#5 – #9",
  ].map((ref): Case => ({
    name: "a recorded answer on " + ref,
    args: numbered,
    plan: head + row(ref),
    expected: hold,
  })),
  {
    name: "an answer via another key of the question",
    args: numbered,
    plan: head + row("#7, #9", ""),
    home: other(old.replace("| cut |", "| #9 |")),
    expected: hold,
  },
];

ownerAnswers.push(
  ...matches,
  {
    name: "a local orchestrator query before ranking",
    plan: record,
    without: "--implementer",
    args: ["--role", "orchestrator", "--coordination", "1", "--ref", "cut"],
    expected: hold,
  },
  {
    name: "an answer before a corrupt ledger",
    plan: record,
    args,
    damaged: { line: "{" },
    expected: hold,
  },
  {
    name: "an earlier basic calendar date",
    args,
    plan: record.replace(at, "20251231").replace("Ship?", "Later?"),
    expected: note,
  },
  {
    name: "a tie ordered by numeric issue then plan stem",
    args: numbered,
    plan: head + row("#7, #10, #9", ""),
    home: { "plans/a.md": old.replace("cut", "#10"), "plans/z.md": old.replace("cut", "#9") },
    expected: hold,
  },
  {
    name: "a preserved repository argument",
    args: [...args, "--repo", "orchard"],
    plan: record,
    expected: hold,
  },
  {
    name: "a leading dash and quote",
    args,
    plan: record.replace('"yes"', `"-don't"`),
    expected: hold,
  },
  {
    name: "a long answer",
    args,
    plan: record.replace('"yes"', '"' + "x".repeat(360) + '"'),
    expected: hold,
  },
  {
    name: "a local day across UTC midnight",
    args,
    plan: record.replace(at, "2025-12-31T23:00:00-03:00").replace("Ship?", "Later?"),
    expected: note,
  },
  {
    name: "a malformed peer beside a valid answer",
    args,
    plan: record,
    home: other(old.replace(history, "{")),
    expected: hold,
  },
  {
    name: "a legacy ID with history",
    args,
    plan: record.replace("| ID |", "| Item |"),
    expected: hold,
  },
  {
    name: "the exact canonical pull label despite unrelated prose",
    args: [...args.slice(0, -1), "github.com/acme/orchard#7"],
    plan: "\u{33479}\n" + head + row("github.com/acme/orchard#7"),
    expected: hold,
  },
);
type Deferred = Case & { reason: string };
export const ownerDefers: Deferred[] = [
  {
    name: "an uncertain column boundary in a matching table",
    args,
    plan: record.replace(" State |", " State\u{33479} |"),
    expected: hold,
    reason: "a plan that names this ref needs Python",
  },
  {
    name: "a nondecimal number after the needs-owner prefix",
    args,
    plan: head + row("cut", history, "no", "needs owner\u00b2"),
    expected: silent,
    reason: "a plan that names this ref needs Python",
  },
  {
    name: "a newer astral letter after the needs-owner prefix",
    args,
    plan: head + row("cut", history, "no", "needs owner\u{33479}"),
    expected: note,
    reason: "a plan that names this ref needs Python",
  },
  {
    name: "a newer astral letter before a forge reference",
    args: numbered,
    plan: head + row("\u{33479}#7"),
    expected: hold,
    reason: "a plan that names this ref needs Python",
  },
  {
    name: "dotless i in the issue URL path",
    args: numbered,
    plan: head + row("https://github.com/acme/orchard/ıssues/7"),
    expected: hold,
    reason: "a plan that names this ref needs Python",
  },
  {
    name: "dotless i in the Repo field of a bare-number decision",
    args: numbered,
    plan: head.replace("Repo: acme/orchard", "Repo: ı/orchard") + row("#7"),
    expected: silent,
    reason: "a plan that names this ref needs Python",
  },
  {
    name: "a custom range limit",
    args: numbered,
    assets: custom.replace("state_prefixes:\n      needs-owner: [decide]", "forge_batch_size: 2"),
    plan: head + row("#6-8"),
    expected: silent,
    reason: "a plan that names this ref needs Python",
  },
];
