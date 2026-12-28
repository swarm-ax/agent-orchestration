// The subject's own rows on `--ref` without `--target` (#617 C1-B5b). `select`, `select-receipt` and
// `dispatch-check` store the flattened ref, and `implementation` the canonical one. A flattened ref
// can also name another repository, so only a verified identity proves it.
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  identity,
  matchesPython,
  MERGE,
  other,
  own,
  paths,
  setup,
} from "./review-only-fixture.test.ts";

const PICKS = [
  "select",
  "select-receipt",
  "select-floor",
  "dispatch-check",
  "escalate",
  "complete",
];

for (const event of [...PICKS, "implementation"])
  void test(`a flattened ${event} row with a verified identity stays native`, (t) => {
    const fx = setup(t);
    const range = { base: fx.base, head: fx.head, run_id: "author-1", role: "implementer" };
    const proof = { adapter: "github", target: fx.target };
    const row = own(event, identity(), range);
    assert.equal(matchesPython(fx, [row, fx.clean]), 0);
    assert.equal(matchesPython(fx, [row, fx.clean], MERGE), 3);
    assert.equal(matchesPython(fx, [row]), 3);
    const adapted = own(event, identity("org/demo", "17", { proof }));
    assert.equal(matchesPython(fx, [own(event), adapted, fx.clean]), 0);
  });

void test("the rows of a normal pull request together stay native", (t) => {
  const fx = setup(t);
  const range = { base: fx.base, head: fx.head };
  const rows = [
    other(fx.target, "demo", { event: "implementation", ref_identity: identity(), ...range }),
    ...PICKS.map((event) => own(event, identity(), { role: "reviewer", ...range })),
    { ...fx.clean, ref_identity: identity() },
  ];
  for (const { flags, merge, merged } of paths(fx)) {
    assert.equal(matchesPython(fx, rows, flags), 0);
    assert.equal(matchesPython(fx, rows, merge), merged);
  }
});

void test("a canonical scope row stays native, as with --target", (t) => {
  const fx = setup(t);
  const range = { base: fx.base, head: fx.head };
  for (const event of ["implementation", "select"])
    for (const extra of [{}, range, { ref_identity: identity(), ...range }]) {
      const row = other(fx.target, "demo", { event, ...extra });
      for (const { flags } of paths(fx)) assert.equal(matchesPython(fx, [row, fx.clean], flags), 0);
      assert.equal(matchesPython(fx, [row, fx.clean], MERGE), 3);
      assert.equal(matchesPython(fx, [row]), 3);
    }
});
