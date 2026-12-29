// `board` over URL refs, pause records and recorded owner decisions, against Python's `board`.
import { createHash } from "node:crypto";
import test from "node:test";

import { check, PLANS, plan, row, type Spec } from "./host-harness.process.test.ts";

const DECIDED =
  "| ID | Item | State | PR / issue | Needs owner | Updated | Decisions | Asked at | Rejected decisions |\n" +
  "|---|---|---|---|---|---|---|---|---|\n";
type Cells = {
  state?: string;
  ref?: string;
  needs?: string;
  decisions?: unknown;
  asked?: string;
  rejected?: string;
};
const asks = (id: string, cells: Cells = {}): string => {
  const given = cells.decisions ?? "";
  const decisions = typeof given === "string" ? given : JSON.stringify(given);
  return `| ${id} | Item ${id} | ${cells.state ?? "pending"} | ${cells.ref ?? ""} | ${cells.needs ?? "yes: pick one"} | | ${decisions} | ${cells.asked ?? ""} | ${cells.rejected ?? ""} |`;
};
// The harness writes bytes, so non-ASCII text goes in as its UTF-8.
const decided = (rows: string[], fields = ""): string =>
  Buffer.from(
    `# Plan\n\n## Current state (rewrite in place)\n\n${fields}\n\n${DECIDED}${rows.join("\n")}\n`,
  ).toString("latin1");
const said = (text: string, at = "2026-03-01T10:00:00+00:00", question = "pick one") => ({
  at,
  text,
  question,
  source: "owner-1",
});
// `json.dumps([id, entry], sort_keys=True)` of `said("Sí, la A")` on row `a3`.
const REFUSED = createHash("sha256")
  .update(
    '["a3", {"at": "2026-03-01T10:00:00+00:00", "question": "pick one", "source": "owner-1", "text": "Sí, la A"}]',
  )
  .digest("hex");
const answered = {
  "alpha.md": decided(
    [
      asks("a1", { ref: "acme/widgets#12", decisions: [said("Sí, la opción A")] }),
      asks("a2", { ref: "acme/widgets#13", decisions: [said("-n is the flag's value")] }),
      asks("a3", { decisions: [said("Sí, la A")], rejected: JSON.stringify([REFUSED]) }),
      asks("a4", { decisions: [said("too old")], asked: "2026-03-02T00:00:00Z" }),
      asks("a5", { decisions: [said("one"), said("two")] }),
      asks("a6", { decisions: [said("other", "2026-02-27T23:00:00-05:00", "another")] }),
      asks("a7", { decisions: "[{" }),
      asks("a8", { rejected: "{}", decisions: [said("kept back")] }),
      asks("a9", { ref: "acme/widgets#30-32" }),
      // Only the closed plan holds an answer for this ref, under another item.
      asks("a10", { ref: "#99, acme/widgets#40" }),
      asks("b1", { state: "done", needs: "no", decisions: [said("first"), said("x".repeat(90))] }),
      asks("b2", { state: "running", needs: "no", decisions: "not json" }),
      asks("b3", { state: "owner decision", needs: "no", decisions: [said("unasked")] }),
    ],
    "Owner thread: owner-1",
  ),
  "beta.md": decided(
    [
      asks("c1", { ref: "https://github.com/acme/widgets/issues/12", needs: "no" }),
      asks("c2", { ref: "[#31](https://github.com/acme/widgets/pull/31)", needs: "yes: other" }),
    ],
    "Owner thread: owner-2",
  ),
  "zeta.md": decided(
    [
      asks("z1", { ref: "#31", needs: "no" }),
      asks("z3", { ref: "#40", needs: "no", decisions: [said("older", "2026-01-09")] }),
      asks("z2", { ref: "#13", needs: "no", decisions: [said("closed source")] }),
    ],
    "Repo: `Acme/Widgets`",
  ).replace("## Current state (rewrite in place)\n", "## Current state\n<!-- orch:closed x -->\n"),
};

const URLS = {
  "u.md": plan([
    row("u1", "running", "https://gitlab.com/acme/widgets/-/merge_requests/3"),
    row("u2", "pending", "https://user:pass@example.test/a/b#4", "yes: see https://example.test"),
    row("u3", "pending", "https://example.test/a/b#4", "yes: same"),
    row("u4", "done", "https://github.com/acme/widgets/pull/9"),
  ]),
};

const paused = (records: object): string => `<!-- orch:paused ${JSON.stringify(records)} -->`;
const HELD = {
  "h.md": plan(
    [
      row("h1", "running", "acme/widgets#12"),
      row("h2", "pending", "#13", "yes: pick"),
      row("h3", "done", "#14"),
      row("h4", "pending", "https://example.test/x", "yes: go"),
    ],
    "Owner thread: owner-1\n\n" +
      paused({
        "item h2": "wait",
        "ref acme/widgets#12": "later",
        "ref https://u:p@example.test/x": "no",
      }),
  ),
  "i.md": plan(
    [row("i1", "done"), row("i2", "pending")],
    "Owner thread: o\n" + paused({ plan: "stop" }),
  ),
  "j.md": "# Plan\n\n## Current state\n\n" + paused({ "item nope": "x" }) + "\nno table\n",
  "k.md": "# Plan\n\n## Current state\n\nno table\n",
};

const many = (count: number, make: (i: string) => [string, string]): Record<string, string> =>
  Object.fromEntries(Array.from({ length: count }, (_, i) => make(String(i).padStart(2, "0"))));
// More than the compact cap in every capped section: answers, earlier days, related rows, row
// lines, close due and stale plans, plus holds on the decision line.
const crowded = {
  "q.md": decided([
    asks("shared", { ref: "acme/widgets#1" }),
    ...Array.from({ length: 13 }, (_, i) => asks(`n${i}`, { decisions: [said(`answer ${i}`)] })),
    ...Array.from({ length: 13 }, (_, i) => {
      const at = `2026-01-${String(i + 1).padStart(2, "0")}`;
      return asks(`e${i}`, { decisions: [said("old", at, "another")] });
    }),
  ]),
  ...many(13, (i) => [`r-${i}.md`, decided([asks("r1", { ref: "acme/widgets#1", needs: "no" })])]),
  ...many(13, (i) => [`done-${i}.md`, plan(["| d1 | Item | done | | no | | 2026-03-01 |"])]),
  ...many(13, (i) => [`held-${i}.md`, plan([row("p1", "pending")], paused({ plan: "stop" }))]),
};
// A month later every open plan is stale; none names an owner, so no nudge is offered.
const LATER = "2026-04-01T00:00:00+00:00";
const tied =
  "preferences: {board: {state_prefixes: {done: ['fix  up'], in-progress: ['fix up']}}}\n";

const recorded: Spec[] = [
  {
    name: "non-finite and malformed decision cells",
    plans: {
      "a.md": decided([
        asks("a1", { decisions: "[NaN]" }),
        asks("a2", { decisions: "[Infinity]" }),
      ]),
    },
  },
  ...["NaN", "Infinity", "-Infinity", "-0.0", "1e400"].map((value) => ({
    name: `decision metadata ${value}`,
    plans: {
      "a.md": decided([
        asks("a1", {
          decisions: `[{"at":"2026-03-01T10:00:00Z","text":"Sí 🌍","question":"pick one","extra":${value}}]`,
        }),
      ]),
    },
    python: "apply:",
  })),
  {
    name: "reject a decision with non-finite metadata by its Python digest",
    plans: {
      "a.md": decided([
        asks("a1", {
          decisions:
            '[{"at":"2026-03-01T10:00:00Z","text":"Sí 🌍","question":"pick one","extra":NaN}]',
          rejected: JSON.stringify([
            createHash("sha256")
              .update(
                '["a1", {"at": "2026-03-01T10:00:00Z", "extra": NaN, "question": "pick one", "text": "Sí 🌍"}]',
              )
              .digest("hex"),
          ]),
        }),
      ]),
    },
  },
  ...["NaN", "Infinity", "-Infinity", "-0.0"].map((value) => ({
    name: `JSON decision metadata ${value}`,
    args: ["--json"],
    plans: {
      "a.md": decided([
        asks("a1", { decisions: `[{"at":"2026-03-01T10:00:00Z","text":"ok","extra":${value}}]` }),
      ]),
    },
  })),
  { name: "recorded answers", plans: answered, python: "\napply: " },
  { name: "recorded answers, full", plans: answered, args: ["--full"], python: "earlier decision" },
  {
    name: "apply command of another plans folder",
    home: { "o ther/a.md": decided([asks("a1", { decisions: [said("yes")] })]) },
    args: ["--full", "--plans-dir", "HOME/o ther"],
    python: "--plans-dir",
  },
  { name: "URL refs", plans: URLS, python: "gitlab.com" },
  { name: "URL refs, full", plans: URLS, args: ["--full"], python: "user:pass@" },
  { name: "pause records", plans: HELD, python: "hold item h/h2" },
  { name: "pause records, full", plans: HELD, args: ["--full"], python: " | paused" },
  { name: "crowded sections", plans: crowded, python: "\nnote: earlier decision" },
  { name: "crowded sections, full", plans: crowded, args: ["--full"], python: "apply: " },
  {
    name: "crowded stale plans",
    plans: many(13, (i) => [`s-${i}.md`, plan([row("s1", "running")])]),
    now: LATER,
    python: "\nstale: ",
  },
  {
    name: "equal state prefixes",
    assets: tied,
    plans: { "t.md": plan([row("t1", "fix up")]) },
    args: ["--full"],
  },
  {
    name: "a linked plan beside a pending decision",
    plans: { "a.md": decided([asks("a1")]) },
    links: { "b.md": "a.md" },
  },
  {
    name: "two open linked plans sharing a ref with a third plan",
    plans: {
      "a.md": decided([asks("a1", { ref: "acme/widgets#7" })]),
      "c.md": decided([asks("c1", { ref: "acme/widgets#7" })]),
    },
    links: { "b.md": "a.md" },
    python: "also: b/a1",
  },
];

const unported: Spec[] = [
  {
    name: "a ref batch size",
    assets: "preferences: {board: {forge_batch_size: 2}}\n",
    plans: PLANS,
    defers: "board.forge_batch_size needs Python",
  },
  {
    name: "a pause record over an invalid item ID",
    plans: { "h.md": plan([row("#1", "pending")], paused({ "item x": "y" })) },
    defers: "pause records over this plan need Python",
  },
  {
    name: "a pause record over repeated item IDs",
    plans: {
      "h.md": plan([row("d", "pending", "#1"), row("d", "done", "#2")], paused({ plan: "y" })),
    },
    defers: "pause records over repeated item IDs need Python",
  },
];

void test("board answers recorded decisions, URL refs and pause records", async (t) => {
  for (const spec of recorded) await t.test(spec.name, () => check(spec));
});

void test("board defers records it cannot read as Python does", async (t) => {
  for (const spec of unported) await t.test(spec.name, () => check(spec));
});
