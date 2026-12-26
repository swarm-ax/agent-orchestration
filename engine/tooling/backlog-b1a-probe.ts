import { distinctOccurrences, type DatedRow } from "../src/backlog/distinct.ts";
import { BacklogIdentity, ledgerRefKey } from "../src/backlog/identity.ts";

const aliases = new Map([["old-widget", "widget"]]);
const model = new BacklogIdentity("old-widget", aliases, [
  { repo: "example/widget", number: 8, state: "open", fresh: true },
  { repo: "other/widget", number: 8, state: "closed", fresh: false },
  { repo: "example/widget", number: 9, state: "open", fresh: true },
]);
const signal = {
  event: "friction",
  repo: "old-widget",
  signature: "hold:land-check:dirty-range",
  ref: "PR-2",
};
const dated: DatedRow[] = [
  [1, signal, 0],
  [2, signal, 3_599_999_999],
  [3, signal, 3_600_000_000],
  [4, { ...signal, unlinked: [] }, 3_600_000_000],
];
const actual = [
  model.key("https://github.com/example/widget/issues/8/", "widget"),
  ledgerRefKey("./tmp/batch 1"),
  model.repository("./tmp/../old-widget"),
  model.key("example/widget#8", "widget"),
  model.observedRepo(["widget", 9]),
  model.ledgerIdentity("other/widget#8", "old-widget"),
  model.context({ ref: "https:-github.com-example-widget-pull-8", repo: "old-widget" }),
  distinctOccurrences(dated, model, 1).map(([line]) => line),
];
const expected = [
  ["example/widget", 8],
  "batch-1",
  "widget",
  ["example/widget", 8],
  "example/widget",
  { key: ["other/widget", 8], forge: "other/widget", observation: ["closed", false] },
  ["widget", "#8"],
  [2, 4],
];
if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error(JSON.stringify(actual));
