import assert from "node:assert/strict";
import { test } from "node:test";

import { fixture, owner } from "./legacy-fixture.test.ts";

for (const host of ["github.com", "gitlab.com"]) {
  const endpoint = host + "/org/demo";
  const target = endpoint + "#7";
  for (const [key, ref] of [
    [target, endpoint + ".git#7"],
    [endpoint + "#8", endpoint + ".git#8"],
    [target, host + "/ORG/demo#7"],
  ] as const) {
    void test("canonical review with conflicting owner " + ref, (t) => {
      const { row, deferred, python } = fixture(t, "", undefined, endpoint);
      const rows = [{ ...row, ref: target }];
      const refs = { [target]: owner, [key]: { ...owner, ref } };
      deferred(rows, refs);
      const { expected } = python(rows);
      assert.equal(expected.exitCode, 3, expected.stdout);
      assert.ok(expected.stdout.includes("record a full review"));
    });
  }
  void test("default port preserves cap identity on " + host, (t) => {
    const { row, deferred, python } = fixture(t, "", undefined, endpoint);
    const ref = host + ":443/org/demo#7";
    const rows = [{ ...row, ref }];
    deferred(rows, { [target]: { ...owner, ref } });
    const { expected } = python(rows);
    assert.equal(expected.exitCode, 0, expected.stdout);
    assert.ok(expected.stdout.includes("(cap) current=same shadow=distinct"));
  });
}

for (const host of ["gitlab.com", "codeberg.org"]) {
  const endpoint = host + "/org/demo";
  for (const ref of ["https://" + endpoint + "/pull/7", host.toUpperCase() + "/org/demo#7"]) {
    void test("unassociated external claim " + ref, (t) => {
      const { row, deferred, python } = fixture(t, "", undefined, endpoint);
      const rows = [{ ...row, ref }];
      assert.equal(deferred(rows, {}).reason, "complex ref");
      const { expected } = python(rows);
      assert.equal(expected.exitCode, ref.includes("://") ? 0 : 3, expected.stdout);
      assert.ok(expected.stdout.includes("(checkout) current=distinct shadow=unresolved"));
    });
  }
}
