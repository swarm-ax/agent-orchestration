import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";

import { fixture, owner, target } from "./legacy-fixture.test.ts";

for (const host of ["github.com", "gitlab.com", "codeberg.org"]) {
  for (const state of [false, true]) {
    if (state && host === "github.com") continue;
    void test(`unassociated claims leave the ledger intact on ${host}, forge-state=${state}`, (t) => {
      const fx = fixture(t, "", undefined, host + "/org/demo");
      if (state) fx.forgeState();
      for (const ref of ["org-Demo#7", "org/demo#7", "ORG/demo#7", "foo/bar#7"]) {
        const rows = [{ ...fx.row, ref }];
        const result = fx.invoke(rows, {});
        const { expected, oracle } = fx.python(rows);
        assert.equal(expected.exitCode, 3, expected.stdout);
        assert.ok(
          expected.stdout.includes(state ? "$CHANGE_REQUEST_URL" : "record a full review"),
          expected.stdout,
        );
        assert.equal(fs.readFileSync(fx.path, "utf8"), fs.readFileSync(oracle, "utf8"));
        assert.deepEqual(result, { status: "defer", reason: "complex ref" });
        assert.ok(!fs.existsSync(fx.path + ".reviews.lock.sqlite"));
      }
    });
  }
}

for (const ref of ["PR-7", "pr-7", "pr_7", "7"]) {
  for (const event of ["review-round", "implementation"]) {
    void test(`checkout shadow for mapped ${event} ${ref}`, (t) => {
      const { row, compare } = fixture(t);
      const rows =
        event === "review-round"
          ? [{ ...row, ref }]
          : [
              { event, ref, repo: row.repo, base: row.base, head: row.head, role: "implementer" },
              { ...row, ref: target },
            ];
      const result = compare(rows, { [target]: { ...owner, ref } });
      assert.ok(result.stdout.includes("(checkout) current=distinct shadow=unresolved"));
    });
  }
}
