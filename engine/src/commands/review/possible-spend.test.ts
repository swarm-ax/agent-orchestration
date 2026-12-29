import assert from "node:assert/strict";
import { test } from "node:test";

import { possibleReviewSpend } from "./possible-spend.ts";
import { asPyRow, rowDigest } from "./round-scope.ts";
import { classifySubject } from "./subject-identity.ts";

const endpoint = "github.com/org/demo";
const target = endpoint + "#7";
const issue = "https://" + endpoint + "/issues/8";
const project = "demo";
const base = "a".repeat(40);
const head = "b".repeat(40);
type Fields = Readonly<Record<string, unknown>>;
const identity = (item: string, kind: string) => ({
  version: 1,
  authority: "github.com",
  repo_path: "org/demo",
  item_id: item,
  kind,
  proof: { fetch: endpoint, route: kind === "pr" ? "pull" : "issues" },
});
const review = (run: string, fields: Fields = {}) => ({
  event: "review-round",
  repo: project,
  ref: target,
  ref_identity: identity("7", "pr"),
  run_id: run,
  result: "clean",
  base,
  head,
  patch_id: "p",
  ...fields,
});
const uncertain = (run: string, fields: Fields = {}) =>
  review(run, { ref: "PR-7", ref_identity: undefined, ...fields });
const linkedReview = review("linked", { ref: issue, ref_identity: identity("8", "issue") });
const linkedImpl = { ...linkedReview, event: "implementation" };
const linkedBlocker = { ...linkedReview, result: "FINDINGS", cap_decision: "redesign" };
const proven = review("first");
const amendment = (parent: Fields) => rowDigest(asPyRow(parent));

type Case = {
  name: string;
  rows: Fields[];
  raw?: string;
  unnamed?: boolean;
  linked?: [number, "same" | "unresolved"][];
  roundCounting?: "patch" | "review";
  spendLimit?: number;
  expected: [possible: number, proven: number, reasons: string[]];
};

// Frozen project_scope and build_count_view answers, using the exact run decoder.
const cases: Case[] = [
  { name: "proven", rows: [proven], expected: [1, 1, []] },
  { name: "uncertain", rows: [uncertain("u")], expected: [1, 0, []] },
  {
    name: "one charge for repeated uncertainty",
    rows: [uncertain("u"), uncertain("u", { charge_v1: 1 })],
    expected: [1, 0, []],
  },
  {
    name: "uncertain slot breaks patch adjacency",
    rows: [proven, uncertain("u"), review("last")],
    expected: [3, 1, ["possible_spend_at_limit"]],
  },
  {
    name: "earlier uncertainty moves the tainted slot to its first ledger position",
    rows: [proven, uncertain("u"), review("middle"), review("last"), review("u")],
    expected: [3, 1, ["possible_spend_at_limit"]],
  },
  {
    name: "charge uses Python numeric equality",
    rows: [proven, review("last", { charge_v1: true })],
    expected: [2, 2, ["possible_spend_at_limit"]],
  },
  {
    name: "legacy patch fallback, preserved patch and adjacency after preservation",
    rows: [
      proven,
      review("next", { patch_id: "", budget_key: "q", preserved_from: "p" }),
      review("last", { patch_id: "q" }),
    ],
    expected: [1, 1, []],
  },
  {
    name: "review count mode",
    rows: [proven, review("last", { preserved_from: "p" })],
    roundCounting: "review",
    spendLimit: 3,
    expected: [2, 2, []],
  },
  {
    name: "amendment before its parent and a legacy amends field",
    rows: [review("amender", { amendment_of: 7, amends: amendment(proven) }), proven],
    roundCounting: "review",
    expected: [1, 1, []],
  },
  {
    name: "uncertain bridge taints two slots without merging them",
    rows: [proven, review("last"), uncertain("last", { amendment_of: amendment(proven) })],
    expected: [2, 0, ["possible_spend_at_limit", "conflicting_slot_link"]],
  },
  {
    name: "indirect uncertain amendment stays outside the proven index",
    rows: [
      proven,
      uncertain("u", { amends: amendment(proven) }),
      uncertain("v", { amends: amendment(uncertain("u", { amends: amendment(proven) })) }),
    ],
    expected: [2, 0, ["possible_spend_at_limit"]],
  },
  {
    name: "exact run spellings remain distinct and identical digests collapse",
    rows: [review("r%2F1"), review("r%2f1"), review("r/1"), review("r/1")],
    roundCounting: "review",
    expected: [3, 3, ["possible_spend_at_limit"]],
  },
  {
    name: "the latest ledger record replaces patch evidence",
    rows: [
      proven,
      review("last", { patch_id: "q", preserved_from: "p" }),
      review("last", { patch_id: "q" }),
    ],
    expected: [2, 2, ["possible_spend_at_limit"]],
  },
  {
    name: "distinct rows contribute neither spend nor reasons",
    rows: [
      review("other", {
        ref: "https://other.example/org/demo/pull/7",
        ref_identity: undefined,
        blocking: true,
        pin: true,
      }),
    ],
    expected: [0, 0, []],
  },
  {
    name: "linked-only review stays outside PR spend",
    rows: [linkedImpl, linkedReview],
    linked: [
      [0, "same"],
      [1, "same"],
    ],
    expected: [0, 0, []],
  },
  {
    name: "linked edge takes precedence over direct discovery",
    raw: issue,
    rows: [linkedImpl, linkedReview],
    linked: [
      [0, "same"],
      [1, "same"],
    ],
    expected: [0, 0, []],
  },
  {
    name: "linked blocker keeps its hold and drops its cap decision even with a direct hit",
    raw: issue,
    rows: [linkedBlocker],
    linked: [[0, "unresolved"]],
    expected: [0, 0, ["possible_blocker"]],
  },
  {
    name: "amendment of a linked-only parent remains a candidate",
    rows: [
      linkedImpl,
      linkedReview,
      review("child", { ref: undefined, ref_identity: undefined, amends: amendment(linkedReview) }),
    ],
    linked: [
      [0, "same"],
      [1, "same"],
    ],
    expected: [1, 0, []],
  },
  {
    name: "cap, pin, author and obligation reasons survive without ordinary spend",
    rows: [
      review("cap", {
        event: "review-cap",
        cap_decision: 5,
        decision: "redesign",
        author_conflict: true,
        obligations: ["check"],
      }),
    ],
    expected: [0, 0, ["cap_decision", "pin", "author_conflict", "obligation"]],
  },
  {
    name: "cap-only slot does not break patch adjacency",
    rows: [proven, uncertain("cap", { cap_decision: "redesign" }), review("last")],
    expected: [1, 1, ["cap_decision"]],
  },
  {
    name: "missing project is a controlling reason",
    unnamed: true,
    rows: [proven],
    expected: [1, 0, ["missing_project"]],
  },
  {
    name: "label conflict and findings are controlling reasons below the limit",
    rows: [uncertain("u", { repo: "old", result: "FINDINGS" })],
    expected: [1, 0, ["possible_blocker", "label_conflict"]],
  },
  {
    name: "move of a possible review is a controlling reason",
    rows: [
      review("move", { ref: "https://github.com/other/demo/pull/7", ref_identity: undefined }),
    ],
    expected: [1, 0, ["move_hold"]],
  },
];

for (const example of cases) {
  void test(example.name, () => {
    const {
      raw = target,
      unnamed,
      rows,
      linked,
      roundCounting = "patch",
      spendLimit = 2,
    } = example;
    const subject = classifySubject(
      {
        raw,
        ...(unnamed === true ? {} : { requested: project }),
        identity: asPyRow(raw === issue ? identity("8", "issue") : identity("7", "pr")),
        aliases: new Map(),
        fetched: new Set([endpoint]),
        present: new Set(),
        history: ["old"],
        linked: new Map(linked),
      },
      rows.map((row, i) => [i, asPyRow(row)]),
    );
    const spend = possibleReviewSpend(subject, { roundCounting, spendLimit });
    assert.deepEqual(
      [spend.possibleSpend, spend.provenSpend, spend.controllingReasons],
      example.expected,
    );
    if (example.name.startsWith("uncertain bridge")) {
      const [first, last, bridge] = subject.rows.map((row) => row.digest);
      assert.deepEqual(
        spend.slots.map(({ digests, unresolved }) => [digests, unresolved]),
        [
          [[first, bridge], true],
          [[last, bridge], true],
        ],
      );
      assert.deepEqual(spend.provenDigests, []);
    }
  });
}
