import { flags, lines, paused, receipt, runCases } from "./verdict-harness.process.test.ts";

// Which paused plans leave the verdict to Python.
await runCases([
  // U+16EA0 is a letter only in Node's newer Unicode, so each reader picks another ref column.
  {
    name: "a header that only one reader splits at a word boundary",
    args: flags({ "--ref": "item-7" }),
    ledger: lines(
      receipt({
        ref: "item-7",
        role: "implementer",
        ref_identity: { version: 1, kind: "local", namespace: "r", local_id: "item-7" },
      }),
    ),
    files: {
      "plans/p.md": `## Current state
| ID | Item | State | \u{16ea0}ref | PR / issue | Needs owner |
| A | Work | pending | item-7 | other | |
<!-- orch:paused {"item A":"wait"} -->
`,
    },
    defers: true,
    refused: true,
  },
  { name: "a plan pausing another pull request", files: paused("ref o/r#13", "#13") },
  { name: "another row lists it", files: paused("ref o/r#13", "#12") },
  { name: "a plan pausing another bare number", files: paused("ref #13", "#13") },
  {
    name: "a plan pausing this bare number",
    files: paused("ref #12"),
    defers: true,
    refused: true,
  },
  {
    name: "a plan pausing a row linked by a bare number",
    files: paused("ref #14", "#12, #14"),
    defers: true,
    refused: true,
  },
  {
    name: "a paused plan notes its number",
    files: { "plans/p.md": `${paused("ref o/r#13", "#13")["plans/p.md"]}\nSee #12.\n` },
  },
  {
    name: "a pause reason notes its number",
    files: {
      "plans/p.md":
        paused("ref o/r#14", "#13")["plans/p.md"]?.replace('"wait"', '"after #12, #14"') ?? "",
    },
  },
  {
    name: "an unrelated note mentions both the requested and paused refs",
    files: { "plans/p.md": `${paused("ref o/r#14")["plans/p.md"]}\n#12 follows #14.\n` },
  },
  {
    name: "a linked row by URL",
    files: paused(
      "ref o/r#14",
      "[x](https://github.com/o/r/pull/12) https://github.com/o/r/pull/14",
    ),
    defers: true,
    refused: true,
  },
  {
    name: "a plan pausing this pull request",
    files: paused("ref o/r#12"),
    defers: true,
    refused: true,
  },
  { name: "a plan pausing its row", files: paused("item A", "#12"), defers: true, refused: true },
  {
    name: "a plan pausing a linked row",
    files: paused("ref o/r#14", "#12, #14"),
    defers: true,
    refused: true,
  },
  { name: "a paused plan naming it", files: paused("plan", "o/r#12"), defers: true, refused: true },
  {
    name: "a pause on a URL with a fragment",
    files: paused("ref https://github.com/o/r/pull/14#discussion_r1", "#12, #14"),
    defers: true,
    refused: true,
  },
  {
    name: "a pause on an item ID",
    files: {
      "plans/p.md": paused("ref i-0a1b", "#12")["plans/p.md"]?.replace("| A |", "| i-0a1b |") ?? "",
    },
    defers: true,
    refused: true,
  },
  {
    name: "a URL with a tab inside its number",
    files: paused("plan", "https://user@github.com/o/r/pull/1\t2"),
    defers: true,
    refused: true,
  },
  {
    name: "a link that joins digits",
    files: paused("plan", "[x](https://github.com/o/r/pull/1)2"),
    defers: true,
    refused: true,
  },
  {
    name: "an unrelated note follows a carriage return after the pause marker",
    files: {
      "plans/p.md":
        paused("ref o/r#14", "#13")["plans/p.md"]?.replace(" -->\n", " -->\r#12 follows #14.\n") ??
        "",
    },
  },
  {
    name: "a paused plan with child threads",
    files: { ...paused("ref o/r#13", "#13"), "plans/p.threads.json": "{}" },
    defers: true,
  },
]);
