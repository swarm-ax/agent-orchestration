import test from "node:test";

import { check, PLANS, type Spec } from "./host-harness.process.test.ts";

// The review advisories of `board --json`: cap actions for ledger rows without a repository.
const ledger = (...rows: object[]): string => rows.map((r) => JSON.stringify(r) + "\n").join("");
const round = (run: string, extra: object = {}) => ({
  event: "review-round",
  ts: "2026-03-04T01:00:00+00:00",
  ref: "#12",
  run_id: run,
  result: "findings",
  finding_classes: { regression: 1 },
  ...extra,
});
const cap = (extra: object = {}) => ({
  event: "review-cap",
  ts: "2026-03-04T02:00:00+00:00",
  ref: "r1",
  decision: "land",
  worker_run: "w1",
  ...extra,
});
const rounds = (count: number, extra: object = {}) =>
  Array.from({ length: count }, (_, i) => round(`run-${i}`, extra));
const json = (name: string, rows: object[], spec: Partial<Spec> = {}): Spec => ({
  name,
  args: ["--json"],
  plans: PLANS,
  home: { "ledger.jsonl": ledger(...rows) },
  ...spec,
});
const quiet = '"warnings":[]';

const answers: Spec[] = [
  json("rounds past the cap", rounds(4), { python: "4 review rounds exceed cap 3" }),
  json("rounds at the cap", rounds(3), { python: "review cap decision needed; run orch.py" }),
  json("rounds below the cap", rounds(2), { python: quiet }),
  json("a clean last round", [...rounds(2), round("z", { result: "clean", finding_classes: {} })], {
    python: quiet,
  }),
  json("a corrected run keeps its place", [...rounds(3), round("run-0", { result: "clean" })], {
    python: "PR-12: review cap",
  }),
  json("rows without a run ID", rounds(3, { run_id: null }), { python: "review cap" }),
  json("a recorded decision", [cap()], { python: "r1: review cap land; run orch.py" }),
  json(
    "the final round's decision",
    [round("w1", { cap_decision: "close-and-redesign" }), cap({ ref: "#12" })],
    {
      python: "review cap close-and-redesign",
    },
  ),
  json("two refs in order", [cap({ ref: "b" }), ...rounds(3), cap({ ref: "a" })], {
    python: "advisory: PR-12",
  }),
  json("rows that name a repository", [...rounds(4, { repo: "widgets" }), cap({ repo: "o/r" })], {
    python: quiet,
  }),
  json("a repository that is not text", rounds(4, { repo: 7 }), { python: "exceed cap" }),
  json("a reviewer's cap row", [cap({ role: "reviewer" })], { python: "review cap land" }),
  json("rows without a ref", rounds(4, { ref: " " }), { python: quiet }),
  json("a row's own round number", rounds(3, { _cap_round: 1 }), { python: "decision needed" }),
  json("a ref to quote", rounds(3, { ref: "a b's" }), { python: "review cap" }),
  // The harness writes latin1, so these are the UTF-8 bytes of the letter.
  json("a ref that is not ASCII", rounds(3, { ref: Buffer.from("ñ").toString("latin1") }), {
    python: "review cap",
  }),
  json(
    "a supplementary Unicode ref",
    rounds(3, { ref: Buffer.from("review 🚀").toString("latin1") }),
    {
      python: "review cap",
    },
  ),
  json("a ref with a newline", rounds(3, { ref: "a\nb" }), { python: "review cap" }),
  json("the configured cap", rounds(2), {
    assets: "providers: []\npreferences: {review: {max_rounds: 1}}\n",
    python: "exceed cap 1",
  }),
  json("the repository's cap", rounds(2), {
    work: { "AGENTS.md": '## Orchestration\n- Review-options: {"max_rounds": 1}\n' },
    python: "exceed cap 1",
  }),
  json("named assets", rounds(3), {
    args: ["--json", "--assets", "HOME/assets.yaml"],
    python: "--assets",
  }),
  json("exceptions page", rounds(4), {
    args: ["--json", "--exceptions"],
    python: "exceed cap",
  }),
  json("no plan of this owner", rounds(4), { args: ["--json", "--mine", "nobody"], python: quiet }),
  json("no plans", rounds(4), { plans: {}, python: quiet }),
  { name: "a text report has none", plans: PLANS, home: { "ledger.jsonl": ledger(...rounds(4)) } },
];

const defers: Spec[] = [
  json("a lone high surrogate in a ref", rounds(3, { ref: "\ud800" }), {
    defers: "board review advisory text needs Python",
  }),
  json("a lone low surrogate in a ref", rounds(3, { ref: "\udc00" }), {
    defers: "board review advisory text needs Python",
  }),
  json("a lone surrogate in a decision", [cap({ decision: "\ud800" })], {
    defers: "board review advisory text needs Python",
  }),
  json("a row behind a byte order mark", [], {
    home: { "ledger.jsonl": Buffer.from(`\uFEFF${ledger(cap())}`).toString("latin1") },
    defers: "a review row starts with a byte order mark",
  }),
  json("a decision that is not text", [cap({ decision: 3 })], {
    defers: "review row field decision is not canonical",
  }),
];

void test("board --json lists Python's review advisories", async (t) => {
  for (const spec of answers) await t.test(spec.name, () => check(spec));
});

void test("board --json defers an advisory it cannot spell", async (t) => {
  for (const spec of defers) await t.test(spec.name, () => check(spec));
});
