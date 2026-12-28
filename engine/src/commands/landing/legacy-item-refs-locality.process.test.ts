import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";

import { fixture, owner, target } from "./legacy-fixture.test.ts";

for (const event of ["review-round", "implementation", "complete", "review-cap"]) {
  for (const field of ["base", "head", "old_base", "old_head", "delta_from", "candidate_parent"]) {
    void test(`foreign ${event} with a local ${field} must defer before locking`, (t) => {
      const fx = fixture(t);
      const other = { event, repo: "other", ref: "PR-7", run_id: "other", [field]: fx.row.head };
      const rows = [other, { ...fx.row, ref: target }];
      const result = fx.invoke(rows, {});
      const { expected } = fx.python(rows);
      assert.equal(expected.exitCode, 3, expected.stdout);
      assert.equal(result.status, "defer", JSON.stringify(result));
      assert.equal(fs.existsSync(fx.path + ".reviews.lock.sqlite"), false);
      assert.equal(fs.existsSync(fx.receipt), false);
      assert.equal(
        fs.readFileSync(fx.path, "utf8"),
        rows.map((r) => JSON.stringify(r) + "\n").join(""),
      );
    });
  }
}

for (const host of ["github.com", "gitlab.com"]) {
  void test("mapped URL keeps every gate observation on " + host, (t) => {
    const endpoint = host + "/org/demo";
    const fx = fixture(t, "", undefined, endpoint);
    const ref = "https://" + endpoint + "/pull/7";
    const refs = { [endpoint + "#7"]: { ...owner, ref } };
    const review = { ...fx.row, ref };
    const author = { event: "complete", repo: "demo", ref, role: "implementer", run_id: "author" };
    const impl = { ...author, event: "implementation", head: review.head, base: review.base };
    fx.held([review, author, impl], refs, "base", "high");
  });
}
void test("non-ranged mapped GitHub author emits a same-item advisory", (t) => {
  const fx = fixture(t);
  const ref = "https://github.com/org/demo/pull/7";
  const author = { event: "complete", repo: "demo", ref, role: "implementer", run_id: "author" };
  const result = fx.compare([author, { ...fx.row, ref: target }], { [target]: { ...owner, ref } });
  assert.ok(result.stdout.includes("(author) current=distinct shadow=same"));
});
