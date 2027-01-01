import assert from "node:assert/strict";
import { test } from "node:test";

import { asPyRow } from "./round-scope.ts";
import { classifySubject, type SubjectSnapshot } from "./subject-identity.ts";

const sha = "a".repeat(40);
const base = { branch: "release", sha, name: "base", current: true };
const aliases = new Map([["alias", "candidate"]]);
const review = { event: "review-round", repo: "candidate" };

function fixture(host: string) {
  const endpoint = host + "/org/demo";
  const raw = endpoint + "#7";
  const identity = {
    version: 1,
    authority: host,
    repo_path: "org/demo",
    item_id: "7",
    kind: host === "github.com" ? "pr" : "unknown",
    proof: { fetch: endpoint },
  };
  const snapshot: SubjectSnapshot = {
    raw,
    requested: "candidate",
    identity: asPyRow(identity),
    base,
    aliases,
    fetched: new Set([endpoint]),
    present: new Set([sha]),
    history: ["old"],
  };
  return { raw, identity, snapshot };
}

// Frozen project_scope outcomes. no_candidate and outside_no_locality are both
// distinct for spend. The request project and the verified base name differ.
for (const host of ["github.com", "forge.example"]) {
  const { raw, identity, snapshot } = fixture(host);
  const github = host === "github.com";
  const cases: [string, object, string, boolean, boolean, (string | undefined)?][] = [
    [
      "candidate only",
      {},
      github ? "same" : "unresolved",
      true,
      false,
      github ? undefined : "route",
    ],
    ["fetch proof", { ref_identity: identity }, "same", true, false],
    ["verified project", { repo: "base" }, "unresolved", true, true, "project"],
    ["foreign", { repo: "other", ref: "PR-7" }, "distinct", false, false],
    ["history", { repo: "old", ref: "PR-7" }, "unresolved", true, true, "project"],
    ["commit", { repo: "other", ref: "PR-7", head: sha }, "unresolved", true, false, "project"],
    ["alias", { repo: "alias", ref_identity: identity }, "same", true, false],
    ["unrelated", { ref: raw.replace("#7", "#8") }, "distinct", false, false],
    ["missing row name", { repo: null }, "unresolved", true, true, "project"],
    ["move", { ref: host + "/org/new#7" }, "unresolved", true, false, "path"],
    ["another authority", { ref: "https://else.example/o/p/pull/7" }, "distinct", true, false],
    ["label only", { ref: "PR-7" }, "unresolved", true, false, "authority"],
    [
      "issue",
      { ref: "https://" + host + "/org/demo/issues/7" },
      github ? "same" : "unresolved",
      true,
      false,
      github ? undefined : "kind",
    ],
    [
      "contradiction",
      { ref_identity: { ...identity, item_id: "8" } },
      "unresolved",
      true,
      false,
      "authority",
    ],
  ];
  for (const [name, fields, relation, local, denyOnly, component] of cases) {
    void test(host + " " + name, () => {
      const row = asPyRow({ ...review, ref: raw, ...fields });
      const result = classifySubject(snapshot, [[42, row]]);
      const item = result.rows[0];
      assert.ok(item);
      assert.deepEqual(
        [item.relation, item.local, item.denyOnly, item.component],
        [relation, local, denyOnly, component],
      );
      assert.equal(item.row, row);
      assert.equal(item.source.derivation.project.source.position, 42);
      assert.equal(item.source.derivation.project.source.digest, item.digest);
      assert.equal(item.digest.length, 64);
    });
  }
}

void test("verified nondefault base, missing declaration and stale tracking tip", () => {
  const { snapshot } = fixture("github.com");
  const result = classifySubject(snapshot, []);
  assert.deepEqual(result.base, base);
  assert.equal(result.verified, "base");
  assert.equal(result.project, "candidate");
  const unnamed = classifySubject({ ...snapshot, base: { ...base, name: null } }, []);
  assert.equal(unnamed.verified, undefined);
  const stale = classifySubject({ ...snapshot, base: { ...base, current: false } }, []);
  assert.equal(stale.verified, undefined);
  assert.equal(stale.base?.current, false);
});

void test("verified linked-only rows keep their edge for exclusion from PR spend", () => {
  const { snapshot } = fixture("github.com");
  const row = asPyRow({ ...review, ref: "https://github.com/org/demo/issues/8" });
  const result = classifySubject({ ...snapshot, linked: new Map([[9, "same"]]) }, [
    [9, row],
    [10, row],
  ]);
  assert.deepEqual(
    result.rows.map((r) => [r.relation, r.linkedOnly]),
    [
      ["same", true],
      ["distinct", false],
    ],
  );
});

void test("locality propagates within the original project and attempt only", () => {
  const { snapshot } = fixture("github.com");
  const row = { ...review, repo: "other", ref: "PR-7", attempt_key: "one" };
  const rows = [
    row,
    { ...row, head: sha },
    { ...row, attempt_key: "two" },
    { ...row, repo: "third" },
  ];
  const result = classifySubject(
    snapshot,
    rows.map((r, i) => [i, asPyRow(r)]),
  );
  assert.deepEqual(
    result.rows.map((r) => r.relation),
    ["unresolved", "unresolved", "distinct", "distinct"],
  );
});

void test("a contradictory item invalidates shorthand proof only within its project", () => {
  const { raw, identity, snapshot } = fixture("forge.example");
  const valid = asPyRow({ ...review, ref: raw, ref_identity: identity });
  const bad = { ...review, ref: raw, ref_identity: { ...identity, item_id: "8" } };
  const same = classifySubject(snapshot, [
    [0, valid],
    [1, asPyRow(bad)],
  ]);
  assert.equal(same.rows[0]?.component, "cohort");
  const foreign = classifySubject(snapshot, [
    [0, valid],
    [1, asPyRow({ ...bad, repo: "other" })],
  ]);
  assert.equal(foreign.rows[0]?.relation, "same");
});

void test("a local identity survives a project alias without a forge or base", () => {
  const identity = asPyRow({
    version: 1,
    kind: "local",
    namespace: "candidate",
    local_id: "topic",
  });
  const snapshot = {
    raw: "topic",
    requested: "candidate",
    identity,
    aliases,
    fetched: new Set<string>(),
    present: new Set<string>(),
    history: [],
  };
  const row = asPyRow({ ...review, ref: "topic", repo: "alias" });
  const result = classifySubject(snapshot, [[4, row]]);
  assert.equal(result.rows[0]?.relation, "same");
  assert.deepEqual(result.rows[0].witnesses, ["alias"]);
});
