// Short ledger labels on `--ref` without `--target` (#617 C1-B4).
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  absent,
  defers,
  matchesPython,
  other,
  paths,
  review,
  setup,
  WITNESSES,
} from "./review-only-fixture.test.ts";

// Strata 05 (plain) and 16 (`--operation merge`) of the C1 measurement.
for (const repo of [undefined, "demo"]) {
  void test(`an unrelated row with repo ${repo} stays native`, (t) => {
    const fx = setup(t);
    for (const ref of ["shop-together#1238-dflash2", "github.com-org-demo#18"]) {
      const row = other(ref, repo);
      assert.equal(matchesPython(fx, [row, fx.clean]), 0);
      assert.equal(matchesPython(fx, [row]), 3);
      assert.equal(matchesPython(fx, [row, fx.clean], ["--operation", "merge"]), 3);
    }
  });
}

void test("a missing-repo row and another repository's #17 together stay native", (t) => {
  const fx = setup(t);
  const rows = [other("shop-together#1238-dflash2"), other("swarmready#17", "swarmready")];
  assert.equal(matchesPython(fx, [...rows, fx.clean]), 0);
  assert.equal(matchesPython(fx, [...rows, fx.clean], ["--operation", "merge"]), 3);
});

const FOREIGN = ["#17", "PR-17", "swarmready#17", "github.com/other/swarmready#17"];
for (const ref of FOREIGN) {
  void test(`another repository's ${ref} without local commits stays native`, (t) => {
    const fx = setup(t);
    const ranged = other(ref, "swarmready", { ...review, base: absent, head: absent });
    const unranged = other(ref, "swarmready", review);
    for (const row of [other(ref, "swarmready"), ranged, unranged]) {
      assert.equal(matchesPython(fx, [row, fx.clean]), 0);
      assert.equal(matchesPython(fx, [row]), 3);
    }
  });
}

void test("another repository's same number with a local commit defers", (t) => {
  const fx = setup(t);
  for (const ref of FOREIGN)
    for (const key of WITNESSES)
      defers(fx, other(ref, "swarmready", { [key]: fx.local }), "foreign commit locality");
});

void test("an aliased repository's same number defers", (t) => {
  const fx = setup(t);
  defers(fx, other("#17", "old-demo"), "unverified ref identity");
  defers(fx, other("#17", "old-demo", review), "alt-unbound-dirty");
});

void test("a row without a repository that can name the subject defers", (t) => {
  const fx = setup(t);
  for (const ref of ["#17", "PR-17", fx.target]) defers(fx, other(ref), "missing repo");
  defers(fx, other("github.com-org-demo#17"), "flattened review-only forge ref");
  // `capRefKey` does not read these spellings, but Python's identity comparison does.
  for (const ref of ["17", "PR_17"]) {
    defers(fx, other(ref), "unverified ref identity");
    defers(fx, other(ref, undefined, review), "unverified ref identity");
  }
});

void test("a repository named like the PR number is not the PR number", (t) => {
  const fx = setup(t, "org/17");
  const ranged = { base: absent, head: absent };
  for (const { flags } of paths(fx))
    for (const route of ["pull/18", "issues/18"])
      for (const extra of [
        { ...review, ...ranged },
        { event: "implementation", ...ranged },
      ]) {
        const row = other(`https://github.com/org/17/${route}`, "swarmready", extra);
        assert.equal(matchesPython(fx, [row, fx.clean], flags), 0);
      }
});
