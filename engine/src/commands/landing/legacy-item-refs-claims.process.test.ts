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

void test("ranged skill telemetry row stays silent in checkout comparison", (t) => {
  const { row, compare } = fixture(t);
  const telemetry = {
    event: "friction",
    repo: row.repo,
    ref: "PR-7",
    base: row.base,
    head: row.head,
    component: "skill:agent-orchestration",
  };
  const result = compare([telemetry, { ...row, ref: target }], {});
  assert.equal(result.exitCode, 0, result.stdout);
  assert.ok(!result.stdout.includes("(checkout)"), result.stdout);
});

for (const host of ["gitlab.com", "codeberg.org"]) {
  const endpoint = host + "/org/demo";
  const item = endpoint + "#7";
  for (const state of [false, true]) {
    void test(`non-GitHub canonical review without ref_identity defers on ${host}, forge-state=${state}`, (t) => {
      const fx = fixture(t, "", undefined, endpoint);
      if (state) fx.forgeState();
      const canon = [{ ...fx.row, ref: item }];
      assert.equal(fx.deferred(canon, {}).reason, "unverified ref identity");
      assert.equal(fx.python(canon).expected.exitCode, 3);
      assert.ok(!fs.existsSync(fx.receipt + ".py"));

      const impl = {
        event: "implementation",
        repo: fx.row.repo,
        ref: "PR-7",
        base: fx.row.base,
        head: fx.row.head,
        role: "implementer",
      };
      const mixed = [impl, { ...fx.row, ref: item }];
      const mapped = { [item]: { ...owner, ref: "PR-7" } };
      assert.equal(fx.deferred(mixed, mapped).reason, "unverified ref identity");
      assert.equal(fx.python(mixed).expected.exitCode, 3);
      assert.ok(!fs.existsSync(fx.receipt + ".py"));
    });

    void test(`non-GitHub mapped reviews keep parity on ${host}, forge-state=${state}`, (t) => {
      const fx = fixture(t, "", undefined, endpoint);
      if (state) fx.forgeState();
      const res1 = fx.compare([{ ...fx.row, ref: "org-Demo#7" }], { [item]: owner });
      assert.equal(res1.exitCode, 0, res1.stdout);

      const impl = {
        event: "implementation",
        repo: fx.row.repo,
        ref: "PR-7",
        base: fx.row.base,
        head: fx.row.head,
        role: "implementer",
      };
      const res2 = fx.compare([impl, { ...fx.row, ref: "PR-7" }], {
        [item]: { ...owner, ref: "PR-7" },
      });
      assert.equal(res2.exitCode, 0, res2.stdout);
    });
  }
}

for (const host of ["github.com", "gitlab.com", "codeberg.org"]) {
  for (const state of [false, true]) {
    if (state && host === "github.com") continue;
    void test(`unassociated non-review local claims defer pre-lock on ${host}, forge-state=${state}`, (t) => {
      const fx = fixture(t, "", undefined, host + "/org/demo");
      if (state) fx.forgeState();
      for (const event of ["implementation", "select", "complete", "self-review"]) {
        for (const ref of ["org-Demo#7", "org/demo#7", "PR-7", "pr-7", "pr_7", "7"]) {
          const rows = [
            {
              event,
              repo: fx.row.repo,
              ref,
              base: fx.row.base,
              head: fx.row.head,
              role: "implementer",
            },
          ];
          const res = fx.deferred(rows, {});
          assert.equal(res.reason, "unverified ref identity");
          if (ref === "org-Demo#7" || ref === "PR-7") {
            const { expected, oracle } = fx.python(rows);
            assert.equal(expected.exitCode, 3, expected.stdout);
            assert.ok(
              expected.stdout.includes(state ? "$CHANGE_REQUEST_URL" : "record a full review"),
              expected.stdout,
            );
            assert.equal(fs.readFileSync(fx.path, "utf8"), fs.readFileSync(oracle, "utf8"));
          }
        }
      }
    });
  }
}
