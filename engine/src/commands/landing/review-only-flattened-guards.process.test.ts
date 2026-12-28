// A flattened ref can name another repository, and a partial identity proves nothing (#617 C1-B5b).
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import {
  defers,
  FLAT,
  identity,
  matchesPython,
  MERGE,
  other,
  own,
  setup,
} from "./review-only-fixture.test.ts";

type Row = Record<string, unknown>;
const FLATTENED = "flattened review-only forge ref";
const UNVERIFIED = "unverified ref identity";
const without = (key: string): Row => {
  const id = identity();
  delete id[key];
  return id;
};

// Both repositories flatten to `github.com-org-a-b#17`.
for (const [path, twin] of [
  ["org-a/b", "org/a-b"],
  ["org/a-b", "org-a/b"],
] as const)
  void test(`${twin} never passes for ${path}, which flattens to the same ref`, (t) => {
    const fx = setup(t, path);
    const ref = "github.com-org-a-b#17";
    for (const event of ["select", "select-receipt", "dispatch-check", "implementation"]) {
      const row = (extra: Row) => other(ref, "demo", { event, ...extra });
      const [mine, theirs] = [
        row({ ref_identity: identity(path) }),
        row({ ref_identity: identity(twin) }),
      ];
      for (const flags of [[], MERGE]) {
        const merged = flags.length === 0 ? 0 : 3;
        assert.equal(matchesPython(fx, [mine, fx.clean], flags), merged);
        defers(fx, theirs, FLATTENED, flags);
        defers(fx, row({}), FLATTENED, flags);
      }
    }
  });

void test("a missing, partial or contradictory identity defers", (t) => {
  const fx = setup(t);
  const claim = { version: 1, kind: "unverified", item_kind: "unknown", item_id: "17" };
  const ids = [
    null,
    "x",
    {},
    ...["version", "kind", "authority", "repo_path", "item_id", "proof"].map(without),
    identity("org/demo", "17", { kind: "unverified" }),
    { ...claim, claim: "github.com/org/demo" },
    identity("org/other"),
    identity("org/demo", "18"),
    identity("org/demo", "17", { authority: "gitlab.com" }),
    identity("org/demo", "17", { proof: { fetch: "github.com/org/other" } }),
  ];
  for (const event of ["select", "select-receipt", "dispatch-check", "implementation"]) {
    defers(fx, other(FLAT, "demo", { event }), FLATTENED);
    for (const id of ids) defers(fx, own(event, id), FLATTENED, event === "select" ? MERGE : []);
  }
});

void test("a verified flattened row that --target also refuses defers", (t) => {
  const fx = setup(t);
  // An identity proves the item, not the project that recorded the row.
  for (const repo of [undefined, "swarmready"])
    defers(fx, other(FLAT, repo, { ref_identity: identity() }), FLATTENED);
  // Only the listed events are independent of the review evidence.
  for (const event of ["review-round", "review-cap", "merge-review-chain"])
    defers(fx, own(event), FLATTENED);
  defers(fx, own("implementation", identity(), { linked_issues: [fx.target] }), FLATTENED);
  defers(fx, other(fx.target, "demo", { event: "implementation", ref_identity: null }), UNVERIFIED);
});

const CATALOG =
  "models:\n" +
  "  - { id: alpha, family: a, provider: pool-a, rating: 30, scores: { high: 30 } }\n" +
  "  - { id: beta, family: b, provider: pool-b, rating: 52, scores: { high: 52 } }\n";
void test("a high-risk landing reads its author from either spelling, as Python does", (t) => {
  const low = setup(t);
  const fx = { ...low, args: low.args.map((arg) => (arg === "low" ? "high" : arg)) };
  writeFileSync(fx.assets, "preferences:\n  review:\n    cross_family_high_risk: true\n");
  const catalog = join(fx.dir, "catalog.yaml");
  writeFileSync(catalog, CATALOG);
  const flags = ["--catalog", catalog, "--available", "pool-a:alpha,pool-b:beta"];
  const range = { base: fx.base, head: fx.head };
  const alpha = { model: "alpha", family: "a", provider: "pool-a", effort: "high" };
  const beta = { model: "beta", family: "b", provider: "pool-b", effort: "high" };
  const about = { role: "reviewer", implementer: "alpha", author_family: "a" };
  const cross = { ...fx.clean, ...about, ...beta, relation: "cross-family" };
  const same = { ...fx.clean, ...about, ...alpha, relation: "same-family" };
  // Without an author row the landing holds, so the pass below proves that the row was read.
  assert.equal(matchesPython(fx, [cross], flags), 3);
  for (const ref of [fx.target, FLAT]) {
    const scope = { event: "implementation", role: "implementer", ref_identity: identity() };
    const author = other(ref, "demo", { ...scope, ...range, ...alpha });
    assert.equal(matchesPython(fx, [author, cross], flags), 0);
    assert.equal(matchesPython(fx, [author, cross], [...flags, ...MERGE]), 3);
    assert.equal(matchesPython(fx, [author, same], flags), 0);
    const rival = { ...author, ref: ref === FLAT ? fx.target : FLAT, ...beta };
    assert.equal(matchesPython(fx, [author, rival, cross], flags), 3);
    const pick = { ...range, role: "reviewer", complexity: "high" };
    const floor = own("select-floor", identity(), pick);
    assert.equal(matchesPython(fx, [author, floor, cross], flags), 0);
  }
});
