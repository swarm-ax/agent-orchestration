import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { test } from "node:test";

import { setup } from "./full-range-fixture.process.test.ts";
import { label, map } from "./legacy-fixture.test.ts";

for (const exact of [true, false]) {
  for (const field of ["null", "empty", "resolves", "delta_from"]) {
    void test("legacy " + field + " on " + (exact ? "exact" : "prior") + " range", (t) => {
      const { args, first, base, commit, run } = setup(t);
      const assets = args[args.indexOf("--assets") + 1];
      assert.ok(assets !== undefined);
      writeFileSync(
        assets,
        "preferences:\n  review:\n    cross_family_high_risk: false\n    legacy_item_refs: " +
          JSON.stringify(map) +
          "\n",
      );
      if (!exact) commit("later");
      const extra =
        field === "delta_from"
          ? { delta_from: base }
          : { resolves: field === "null" ? null : field === "empty" ? [] : ["old"] };
      const { actual, py, saved, expected } = run([{ ...first, ref: label, ...extra }]);
      assert.equal(py.exitCode, exact && field !== "delta_from" ? 0 : 3, py.stdout + py.stderr);
      if (exact) {
        // Native legacy provenance checks are stricter than Python's shadow identity projection.
        assert.equal(actual.status, "handled");
        assert.equal(actual.exitCode, field === "empty" ? 0 : 3, actual.stdout);
        if (actual.exitCode === 0) {
          assert.equal(py.exitCode, 0);
          assert.ok(expected);
          assert.ok(saved);
        } else {
          assert.ok(actual.stdout.includes("invalid legacy review"), actual.stdout);
          assert.equal(saved, null);
        }
      } else {
        assert.equal(actual.status, "defer");
        assert.equal(saved, null);
      }
    });
  }
}
void test("a canonical amendment cannot hide a prior legacy delta with the same run ID", (t) => {
  const { args, first, base, commit, run } = setup(t, '- Review-options: {"max_rounds":4}\n');
  const assets = args[args.indexOf("--assets") + 1];
  assert.ok(assets !== undefined);
  writeFileSync(
    assets,
    "preferences:\n  review:\n    legacy_item_refs: " + JSON.stringify(map) + "\n",
  );
  const { actual, saved } = run([
    { ...first, ref: label, delta_from: base },
    { ...first, head: commit("tip") },
  ]);
  assert.deepEqual(actual, { status: "defer", reason: "invalid cross-range" });
  assert.equal(saved, null);
});
