import { type Case, HEAD, NOW, plan, row, runCases, SEP } from "./item-harness.process.test.ts";

// Differential parity for `item <plan> <id> --needs-owner TEXT` (see item-harness.process.test.ts):
// the owner question `yes: <text>`, its `Asked at` stamp in the offset `--now` gives, the cleared
// `Rejected decisions`, and the blocked advisory a question runs in any state.
const FIELDS = ["Owner thread: t-1", "Repo: o/r"];
const ASSETS = { "assets.yaml": "providers: []\n" };
const ASKS = `${HEAD} Asked at | Rejected decisions |`;
const ASKS_SEP = `${SEP} --- | --- |`;
const asking = (owner: string, asked: string, rejected = "", state = "pending"): string =>
  `${row("a", "First", state, owner)} ${asked} | ${rejected} |`;
const STAMP = "2026-01-01T00:00:00.000000+00:00";
const ask = (name: string, args: string[], more: Partial<Case> = {}): Case => ({
  name: `needs owner ${name}`,
  args: ["p.md", "a", ...args, ...NOW],
  home: ASSETS,
  files: { "p.md": plan([row("a", "First")], FIELDS) },
  ...more,
});
const inTable = (rows: string[], head = ASKS, sep = ASKS_SEP): Partial<Case> => ({
  files: { "p.md": plan(rows, FIELDS, head, sep) },
});
// Three friction rows make a retro due when a row turns done (see item-retro.process.test.ts).
// `#99` is no ref of the row (`row` gives it `#1`), so the blocked advisory still fires.
const friction = (ref: string): string =>
  ["P1", "P2", "P3"]
    .map((severity) => {
      const at = { ts: "2026-02-03T01:00:00+00:00", event: "friction", repo: "r", ref, note: "n" };
      return `${JSON.stringify({ ...at, severity })}\n`;
    })
    .join("");
const due = (ref: string): Partial<Case> => ({
  home: { ...ASSETS, "ledger.jsonl": friction(ref) },
});
const DONE = ["--state", "done", "--needs-owner", "pick"];
const NEW_DONE = ["p.md", "Second", "--new", ...DONE, ...NOW];
const clash = (name: string, args: string[]): Case =>
  ask(`beside --no-needs-owner ${name} defers`, args, {
    defers: true,
    reason: "exclusive flags clash",
  });

const cases: Case[] = [
  ask("adds the question and its two columns", ["--needs-owner", "  pick one  "]),
  ask("refuses an empty question", ["--needs-owner", "  "]),
  ask("refuses a question given with an equals sign and no text", ["--needs-owner="]),
  ask("refuses a question that is not one line", ["--needs-owner", "a\tb"]),
  ask("with a state change", ["--state", "blocked", "--needs-owner", "pick"]),
  ask("with a note and a ref", ["--note", "n", "--ref", "#5", "--needs-owner", "pick"]),
  ask("in a --json page", ["--needs-owner", "pick", "--json"]),
  ask("keeps the stamp of the same question", ["--needs-owner", "pick"], {
    ...inTable([asking("yes: pick", "2026-01-01T00:00:00.000000+00:00", "r")]),
  }),
  ask("stamps the same question without a stamp", ["--needs-owner", "pick"], {
    ...inTable([asking("yes: pick", "", "r")]),
  }),
  ask("stamps another question and clears the rejected decisions", ["--needs-owner", "go"], {
    ...inTable([asking("yes: pick", "2026-01-01T00:00:00.000000+00:00", "r")]),
  }),
  ask("writes the columns where the table has them", ["--needs-owner", "pick"], {
    ...inTable(
      [`| a | First | pending | #1 | no |  |  |  |  |  |  |`],
      `${HEAD} Rejected decisions | Asked at |`,
      ASKS_SEP,
    ),
  }),
  ask("quiet after friction for the row", ["--needs-owner", "pick"], {
    home: {
      ...ASSETS,
      "ledger.jsonl": `${JSON.stringify({ ts: "2026-02-03T01:00:00+00:00", event: "friction", repo: "r", ref: "a", note: "n" })}\n`,
    },
  }),
  ask("stamps a UTC --now with +00:00", ["--needs-owner", "pick"], {
    args: ["p.md", "a", "--needs-owner", "pick", "--now", "2026-02-03T04:05:06Z"],
  }),
  ask("stamps a -00:00 --now with +00:00", ["--needs-owner", "pick"], {
    args: ["p.md", "a", "--needs-owner", "pick", "--now", "2026-02-03T04:05:06.5-00:00"],
  }),
  ask("stamps a negative offset", ["--needs-owner", "pick"], {
    args: ["p.md", "a", "--needs-owner", "pick", "--now", "2026-02-03T04:05:06.123-05:30"],
  }),
  ask("on a new item", [], {
    args: ["p.md", "Second", "--new", "--state", "pending", "--needs-owner", "pick", ...NOW],
  }),
  clash("after it", ["--needs-owner", "pick", "--no-needs-owner"]),
  clash("before it", ["--no-needs-owner", "--needs-owner", "pick"]),
  clash("after it with an extra word", ["--needs-owner", "pick", "--no-needs-owner", "extra"]),
  clash("before it with an extra word", ["--no-needs-owner", "--needs-owner", "pick", "extra"]),
  ask("turning done runs the blocked and the retro advisories", DONE, due("#99")),
  ask("turning done after friction for the row runs the retro advisory", DONE, due("a")),
  ask("on a new done item runs both advisories", [], { args: NEW_DONE, ...due("#99") }),
  ask("turning done in a --json page runs both advisories", [...DONE, "--json"], due("#99")),
  ask("turning done in a --json page after friction for the row", [...DONE, "--json"], due("a")),
  ask("on a new done item in a --json page", [], { args: [...NEW_DONE, "--json"], ...due("#99") }),
  ask("turning done defers where the retro advisory does", DONE, {
    ...due("#99"),
    files: {
      "p.md": plan([row("a", "First")], FIELDS),
      "AGENTS.md": '## Orchestration\n- Retro: {"min_gap_hours": -1}\n',
    },
    defers: true,
    reason: "an invalid Retro policy value",
  }),
  ask("reopening a done row with a question", ["--state", "pending", "--needs-owner", "pick"], {
    files: { "p.md": plan([row("a", "First", "done")], FIELDS) },
  }),
  ask(
    "reopening a done row that asks it with a stamp",
    ["--state", "pending", "--needs-owner", "pick"],
    {
      ...inTable([asking("yes: pick", STAMP, "r", "done")]),
    },
  ),
  ask("not given, reopening a done row that asks one", ["--state", "pending"], {
    files: { "p.md": plan([row("a", "First", "done", "yes: pick")], FIELDS) },
  }),
  ask("not given, reopening a done row that asks one with a stamp", ["--state", "blocked"], {
    ...inTable([asking("yes: pick", STAMP, "r", "done")]),
  }),
  ask("not given, reopening a done row that asks none", ["--state", "pending"], {
    ...inTable([asking("no", STAMP, "r", "done")]),
  }),
  ask("cleared while reopening a done row", ["--state", "pending", "--no-needs-owner"], {
    ...inTable([asking("yes: pick", STAMP, "r", "done")]),
  }),
  ask("not given, a done row that asks one stays done", ["--state", "done", "--note", "n"], {
    ...inTable([asking("yes: pick", STAMP, "r", "done")]),
  }),
  ask("not given, a state change on a row that asks one", ["--state", "blocked"], {
    ...inTable([asking("yes: pick", STAMP, "r")]),
  }),
  ask("not given, a note on a done row that asks one", ["--note", "n"], {
    ...inTable([asking("yes: pick", STAMP, "r", "done")]),
  }),
  ask("owner-thread valid on plan with Owner thread", ["--owner-thread", "t-2"]),
  ask("owner-thread used when plan lacks Owner thread", ["--owner-thread", "t-2"], {
    files: { "p.md": plan([row("a", "First")], ["Repo: o/r"]) },
  }),
  ask("owner-thread invalid refused", ["--owner-thread", "bad id"]),
];

await runCases(cases);
