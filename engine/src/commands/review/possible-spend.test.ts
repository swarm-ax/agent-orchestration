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
      assert.deepEqual(spend.unresolvedSlotDigests, new Set([first, last, bridge]));
      assert.deepEqual(spend.conflictingDigests, new Set());
    }
  });
}

function evaluate(
  rows: Fields[],
  opts: {
    raw?: string;
    unnamed?: boolean;
    aliases?: [string, string][];
    linked?: [number, "same" | "unresolved"][];
    roundCounting?: "patch" | "review";
    spendLimit?: number;
  } = {},
) {
  const {
    raw = target,
    unnamed,
    aliases = [],
    linked,
    roundCounting = "patch",
    spendLimit = 2,
  } = opts;
  const subject = classifySubject(
    {
      raw,
      ...(unnamed === true ? {} : { requested: project }),
      identity: asPyRow(raw === issue ? identity("8", "issue") : identity("7", "pr")),
      aliases: new Map(aliases),
      fetched: new Set([endpoint]),
      present: new Set(),
      history: ["old"],
      linked: new Map(linked),
    },
    rows.map((row, i) => [i, asPyRow(row)]),
  );
  return { subject, spend: possibleReviewSpend(subject, { roundCounting, spendLimit }) };
}

void test("lowerDisplayCount and slot legacyHit respect aliases, capRefKey, merging, and ordinary patch rules", () => {
  // Proven + legacy-hit aliased uncertain + proven with same patch: ordinary counting keeps adjacency.
  const samePatch = evaluate(
    [proven, uncertain("u1", { repo: "old", ref: "PR-007" }), review("last")],
    { aliases: [["old", project]], spendLimit: 3 },
  );
  assert.equal(samePatch.spend.possibleSpend, 3);
  assert.equal(samePatch.spend.provenSpend, 1);
  assert.equal(samePatch.spend.lowerDisplayCount, 1);
  assert.deepEqual(
    samePatch.spend.slots.map((s) => [s.unresolved, s.legacyHit]),
    [
      [false, false],
      [true, true],
      [false, false],
    ],
  );

  // Preserved patch chain bridged through a legacy-hit uncertain slot.
  const preserved = evaluate(
    [
      proven,
      uncertain("u1", { patch_id: "q", preserved_from: "p" }),
      review("last", { patch_id: "q" }),
    ],
    { spendLimit: 3 },
  );
  assert.equal(preserved.spend.possibleSpend, 3);
  assert.equal(preserved.spend.provenSpend, 2);
  assert.equal(preserved.spend.lowerDisplayCount, 1);

  // charge_v1 and review mode still charge legacy-hit uncertain slots.
  const charged = evaluate([proven, uncertain("u1", { charge_v1: 1 }), review("last")], {
    spendLimit: 3,
  });
  assert.equal(charged.spend.lowerDisplayCount, 2);
  const reviewMode = evaluate([proven, uncertain("u1"), review("last")], {
    roundCounting: "review",
    spendLimit: 3,
  });
  assert.equal(reviewMode.spend.lowerDisplayCount, 3);
});

void test("legacyHit ORs across merged uncertain members and ignores proven taint targets", () => {
  // Merging a non-matching and matching uncertain row in the same run preserves legacyHit = true.
  const merged = evaluate([
    uncertain("u1", { repo: "old", ref: "PR-7" }),
    uncertain("u1", { ref: "PR-7" }),
  ]);
  assert.deepEqual(
    merged.spend.slots.map((s) => [s.unresolved, s.legacyHit]),
    [[true, true]],
  );
  assert.equal(merged.spend.lowerDisplayCount, 1);

  // A proven slot tainted by a foreign-project uncertain amendment stays legacyHit = false.
  const tainted = evaluate([
    proven,
    uncertain("u1", { repo: "old", ref: "PR-7", amendment_of: amendment(proven) }),
  ]);
  assert.deepEqual(
    tainted.spend.slots.map((s) => [s.unresolved, s.legacyHit]),
    [[true, false]],
  );
  assert.equal(tainted.spend.possibleSpend, 1);
  assert.equal(tainted.spend.provenSpend, 0);
  assert.equal(tainted.spend.lowerDisplayCount, 0);

  // Unnamed request matches unnamed uncertain row (None == None) but not a named row.
  const unnamed = evaluate([uncertain("u1", { repo: null }), uncertain("u2")], { unnamed: true });
  assert.deepEqual(
    unnamed.spend.slots.map((s) => [s.unresolved, s.legacyHit]),
    [
      [true, true],
      [true, false],
    ],
  );
  assert.equal(unnamed.spend.lowerDisplayCount, 1);
});

void test("conflictingDigests exposes duplicate digest conflicts even outside review slots", () => {
  // Byte-identical implementation rows with conflicting linked vs unlinked outcomes.
  const impl = evaluate([linkedImpl, linkedImpl], { linked: [[0, "same"]] });
  const implDigest = impl.subject.rows[0]?.digest;
  assert.notEqual(implDigest, undefined);
  assert.deepEqual(impl.spend.slots, []);
  assert.deepEqual(impl.spend.unresolvedSlotDigests, new Set());
  assert.deepEqual(impl.spend.conflictingDigests, new Set([implDigest]));
  assert.ok(impl.spend.controllingReasons.includes("duplicate_digest_conflict"));

  // Byte-identical review-round rows with conflicting outcomes taint both sets.
  const rev = evaluate([proven, proven], { linked: [[0, "unresolved"]] });
  const revDigest = rev.subject.rows[0]?.digest;
  assert.notEqual(revDigest, undefined);
  assert.deepEqual(rev.spend.provenDigests, []);
  assert.deepEqual(rev.spend.conflictingDigests, new Set([revDigest]));
  assert.deepEqual(rev.spend.unresolvedSlotDigests, new Set([revDigest]));
});
