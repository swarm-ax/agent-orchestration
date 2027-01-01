import assert from "node:assert/strict";
import { test } from "node:test";

import { asPyRow, rowDigest } from "./round-scope.ts";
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

function classify(q: SubjectSnapshot, ...rows: object[]) {
  return classifySubject(
    q,
    rows.map((r, i) => [i, asPyRow({ ...review, ...r })]),
  ).rows;
}
void test("two fetched paths still require complete identities", () => {
  const { snapshot } = fixture("forge.example");
  const fetch = "forge.example/me/demo";
  const q = { ...snapshot, fetched: new Set([...snapshot.fetched, fetch]) };
  assert.equal(classify(q, { ref: fetch + "#7" })[0]?.reason, "move");
});
for (const repo of ["other", "old"]) {
  void test("two remote paths need common commits for " + repo, () => {
    const { snapshot, identity } = fixture("github.com");
    const fetch = "github.com/me/demo";
    const q = { ...snapshot, fetched: new Set([...snapshot.fetched, fetch]) };
    const row = {
      repo,
      ref: fetch + "#7",
      ref_identity: { ...identity, repo_path: "me/demo", proof: { fetch } },
    };
    assert.equal(classify(q, row)[0]?.reason, "label_conflict");
    assert.equal(classify(q, { ...row, head: sha })[0]?.relation, "distinct");
  });
}
void test("opposing routes invalidate a non-shared shorthand cohort", () => {
  const { snapshot, raw, identity } = fixture("forge.example");
  const rows = classify(
    snapshot,
    { ref: raw, ref_identity: identity },
    { ref: "https://forge.example/org/demo/merge_requests/7" },
    { ref: "https://forge.example/org/demo/issues/7" },
  );
  assert.equal(rows[0]?.component, "cohort");
});
void test("contradictory GitHub route taints other cohort members", () => {
  const { snapshot, raw, identity } = fixture("github.com");
  const rows = classify(
    snapshot,
    { ref: raw },
    { ref: "https://github.com/org/demo/issues/7", ref_identity: identity },
  );
  assert.equal(rows[0]?.component, "cohort");
});
void test("truncated witnesses share locality", () => {
  const { snapshot } = fixture("github.com");
  const ref = "x".repeat(64);
  const raw = ref + "tail";
  const q = {
    ...snapshot,
    raw,
    identity: asPyRow({ kind: "local", version: 1, namespace: "candidate", local_id: raw }),
  };
  const row = { repo: "other", ref };
  assert.equal(classify(q, row, { ...row, head: sha })[0]?.reason, "label_conflict");
});
void test("parent locality feeds the child attempt regardless of order", () => {
  const { snapshot } = fixture("github.com");
  const row = { repo: "other", ref: "PR-7" };
  const parent = { ...row, head: sha, attempt_key: "one" };
  const child = { ...row, attempt_key: "two" };
  const amendment_of = classify(snapshot, parent)[0]?.digest;
  assert.equal(
    classify(snapshot, child, { ...child, amendment_of }, parent)[0]?.reason,
    "label_conflict",
  );
});

const digest = (row: object) => rowDigest(asPyRow({ ...review, ...row }));

for (const duplicated of [false, true]) {
  void test(`locality matches Python, duplicated parent digest=${duplicated}`, () => {
    const { raw, identity, snapshot } = fixture("github.com");
    const fetch = "github.com/me/demo";
    const q = { ...snapshot, fetched: new Set([...snapshot.fetched, fetch]) };
    const other = { repo: "other", ref: "PR-7" };
    const parent = { ...other, ref: "PR-8" };
    const parent_digest = digest(parent);
    const donor = { ...other, attempt_key: "one", head: sha, parent_digest };
    const rows = classify(
      q,
      { ...other, ref: `https://${fetch}/pull/7`, attempt_key: "one" },
      donor,
      { ...other, ref: raw, ref_identity: identity, attempt_key: "one" },
      { ...other, attempt_key: "two", parent_digest: digest(donor) },
      { ...other, attempt_key: "three", parent_digest },
      { ...other, attempt_key: "three", head: sha },
      ...(duplicated ? [parent, parent] : [parent]),
    );
    const local = ["unresolved", true, false, "project"];
    const outside = ["distinct", false, false, undefined];
    assert.deepEqual(
      rows.slice(0, 6).map((r) => [r.relation, r.local, r.denyOnly, r.component]),
      [
        duplicated ? local : ["distinct", true, false, undefined],
        local,
        local,
        duplicated ? outside : local,
        duplicated ? outside : local,
        local,
      ],
    );
  });
}

void test("a unique direct parent still binds when it cites a duplicated digest", () => {
  const { raw, identity, snapshot } = fixture("github.com");
  const parent = { repo: "other", ref: "PR-8" };
  const direct = { ref: raw, ref_identity: identity, parent_digest: digest(parent) };
  const [bound] = classify(
    snapshot,
    { ref: "PR-9", parent_digest: digest(direct) },
    direct,
    parent,
    parent,
  );
  assert.ok(bound);
  assert.deepEqual(
    [bound.direct, bound.relation, bound.local, bound.component],
    [false, "unresolved", false, "authority"],
  );
});

void test("derive legacy local labels without altering the row", () => {
  const { snapshot } = fixture("github.com");
  const raw = "my-topic";
  const identity = asPyRow({ version: 1, kind: "local", namespace: "candidate", local_id: raw });
  const item = classify({ ...snapshot, raw, identity }, { ref: raw })[0];
  assert.equal(item?.relation, "same");
  assert.equal(item.row.has("ref_identity"), false);
});
for (const ref of [
  "org/demo#7",
  "forge.example/org/demo.git#7",
  "forge.example-org-demo#7",
  "org-demo#7",
]) {
  void test("stored shorthand " + ref, () => {
    const { snapshot, identity } = fixture("forge.example");
    assert.equal(classify(snapshot, { ref, ref_identity: identity })[0]?.relation, "same");
  });
}
void test("an input projection alone cannot prove shorthand", () => {
  const { snapshot, identity, raw } = fixture("forge.example");
  const q = { ...snapshot, raw: "forge.example-org-demo#7" };
  assert.equal(classify(q, { ref: raw, ref_identity: identity })[0]?.relation, "unresolved");
});

for (const [raw, alternate] of [
  ["my-topic", "my topic"],
  ["feat-x", "feat/x"],
] as const) {
  for (const reverse of [false, true]) {
    void test(`locality crosses item and spelling witnesses for ${raw}, reverse=${reverse}`, () => {
      const local = (namespace: string, local_id: string) => ({
        version: 1,
        kind: "local",
        namespace,
        local_id,
      });
      const q = {
        ...fixture("github.com").snapshot,
        raw,
        identity: asPyRow(local("candidate", raw)),
      };
      const row = { repo: "other", ref: raw };
      const parent = { ...row, ref_identity: local("other", raw), head: sha, attempt_key: "one" };
      const child = { ...row, ref_identity: local("other", alternate) };
      const amendment_of = classify(q, parent)[0]?.digest;
      const rows = [parent, child, { ...child, attempt_key: "two", amendment_of }];
      const results = classify(q, ...(reverse ? rows.reverse() : rows));
      assert.deepEqual(
        results.map((r) => r.reason),
        ["label_conflict", "label_conflict", "label_conflict"],
      );
    });
  }
}

for (const clean of [false, true]) {
  for (const stored of [false, true]) {
    void test(`live PR proof conflicts with issue evidence, clean=${clean}, stored=${stored}`, () => {
      const { raw, identity, snapshot } = fixture("ghe.corp.example");
      const live = { ...identity, kind: "pr", proof: { adapter: "github", target: raw } };
      const issue = { ...identity, kind: "issue", proof: { ...identity.proof, route: "issues" } };
      const rows = classify(
        snapshot,
        { ref: raw, ref_identity: identity },
        { ref: clean ? raw.replaceAll("/", "-") : raw, ref_identity: live },
        stored
          ? { ref: raw, ref_identity: issue }
          : { ref: "https://ghe.corp.example/org/demo/issues/7" },
      );
      assert.deepEqual(
        rows.map((r) => [r.relation, r.component]),
        Array(3).fill(["unresolved", "cohort"]),
      );
    });
  }
}

void test("a route-free live PR in a different project cannot taint shorthand", () => {
  const { raw, identity, snapshot } = fixture("ghe.corp.example");
  const live = { ...identity, kind: "pr", proof: { adapter: "github", target: raw } };
  const rows = classify(
    snapshot,
    { ref: raw, ref_identity: identity },
    { repo: "other", ref: raw, ref_identity: live },
    { ref: "https://ghe.corp.example/org/demo/issues/7" },
  );
  assert.equal(rows[0]?.relation, "same");
});

// F13: a project-less row fails project first, so its route/kind contradiction cannot taint the cohort.
for (const host of ["forge.example", "github.com"]) {
  const { raw, identity, snapshot } = fixture(host);
  const endpoint = host + "/org/demo";
  const good = { ref: raw, ref_identity: identity };
  const pullIdentity = { ...identity, kind: "pr", proof: { fetch: endpoint, route: "pull" } };
  for (const ref of [
    `https://${endpoint}/issues/7`,
    `https:-${endpoint.replaceAll("/", "-")}-issues-7`,
  ]) {
    void test(`F13 project-less contradictory row does not taint cohort (${host}, ${ref})`, () => {
      const rows = classify(snapshot, good, { repo: null, ref, ref_identity: pullIdentity });
      assert.deepEqual(
        rows.map((r) => [r.relation, r.component]),
        [
          ["same", undefined],
          ["unresolved", "project"],
        ],
      );
    });
  }
  void test(`F13 control: named contradictory row still taints cohort (${host})`, () => {
    const rows = classify(snapshot, good, {
      ref: `https://${endpoint}/issues/7`,
      ref_identity: pullIdentity,
    });
    assert.equal(rows[0]?.component, "cohort");
  });
}

void test("F13 control: project-less row still contributes its observed route to non-shared cohorts", () => {
  const { raw, identity, snapshot } = fixture("forge.example");
  const endpoint = "forge.example/org/demo";
  const pullIdentity = { ...identity, kind: "pr", proof: { fetch: endpoint, route: "pull" } };
  const rows = classify(
    snapshot,
    { ref: raw, ref_identity: identity },
    { repo: null, ref: `https://${endpoint}/issues/7`, ref_identity: pullIdentity },
    { ref: `https://${endpoint}/pull/7` },
  );
  assert.deepEqual(
    rows.map((r) => [r.relation, r.component]),
    [
      ["unresolved", "cohort"],
      ["unresolved", "project"],
      ["unresolved", "cohort"],
    ],
  );
});

// F14: local vs non-unproven forge item with different item id is distinct even when parent-bound.
for (const host of ["forge.example", "github.com"]) {
  const { snapshot } = fixture(host);
  const endpoint = host + "/org/demo";
  const localReq: SubjectSnapshot = {
    ...snapshot,
    raw: "topic",
    identity: asPyRow({ version: 1, kind: "local", namespace: "candidate", local_id: "topic" }),
  };
  const parent = { ref: "topic" };
  const parentDigest = digest(parent);
  const unknownEight = {
    version: 1,
    authority: host,
    repo_path: "org/demo",
    item_id: "8",
    kind: "unknown",
    proof: { fetch: endpoint },
  };
  const fullEight = { ...unknownEight, kind: "pr", proof: { fetch: endpoint, route: "pull" } };

  void test(`F14 local request vs parent-bound forge shorthand/observed route (${host})`, () => {
    const shorthandRows = classify(localReq, parent, {
      ref: `${endpoint}#8`,
      parent_digest: parentDigest,
      ref_identity: unknownEight,
    });
    assert.deepEqual(
      shorthandRows.map((r) => [r.relation, r.component]),
      [
        ["same", undefined],
        ["distinct", undefined],
      ],
    );
    const observedRows = classify(localReq, parent, {
      ref: `https://${endpoint}/pull/8`,
      parent_digest: parentDigest,
      ref_identity: unknownEight,
    });
    assert.deepEqual(
      observedRows.map((r) => [r.relation, r.component]),
      [
        ["same", undefined],
        ["distinct", undefined],
      ],
    );
    // Controls: unlinked child and complete-proof child remain distinct.
    assert.equal(
      classify(localReq, parent, { ref: `${endpoint}#8`, ref_identity: unknownEight })[1]?.reason,
      "no_candidate",
    );
    assert.equal(
      classify(localReq, parent, {
        ref: `${endpoint}#8`,
        parent_digest: parentDigest,
        ref_identity: fullEight,
      })[1]?.relation,
      "distinct",
    );
  });

  void test(`F14 symmetric shorthand request vs parent-bound local child (${host})`, () => {
    const shReq: SubjectSnapshot = {
      ...snapshot,
      raw: `${endpoint}#8`,
      identity: asPyRow(unknownEight),
    };
    const shParent = { ref: `${endpoint}#8`, ref_identity: unknownEight };
    const rows = classify(shReq, shParent, { ref: "topic", parent_digest: digest(shParent) });
    assert.deepEqual(
      rows.map((r) => [r.relation, r.component]),
      [
        ["same", undefined],
        ["distinct", undefined],
      ],
    );
  });
}

void test("F14 control: unverified forge child on non-GitHub stays unresolved", () => {
  const { snapshot } = fixture("forge.example");
  const localReq: SubjectSnapshot = {
    ...snapshot,
    raw: "topic",
    identity: asPyRow({ version: 1, kind: "local", namespace: "candidate", local_id: "topic" }),
  };
  const parent = { ref: "topic" };
  const rows = classify(localReq, parent, {
    ref: "forge.example/org/demo#8",
    parent_digest: digest(parent),
  });
  assert.deepEqual(
    rows.map((r) => [r.relation, r.component]),
    [
      ["same", undefined],
      ["unresolved", "route"],
    ],
  );
});

void test("github PR request matches unknown-kind fetch shorthand on same item", () => {
  const { raw, identity, snapshot } = fixture("github.com");
  const rows = classify(snapshot, { ref: raw, ref_identity: { ...identity, kind: "unknown" } });
  assert.deepEqual(
    rows.map((r) => [r.relation, r.component]),
    [["same", undefined]],
  );
});

void test("contradictory endpoint does not emit a move hold", () => {
  const { snapshot } = fixture("forge.example");
  const moved = {
    version: 1,
    authority: "forge.example",
    repo_path: "other/demo",
    item_id: "7",
    kind: "pr",
    proof: { fetch: "forge.example/other/demo", route: "pull" },
  };
  assert.deepEqual(
    classify(snapshot, {
      ref: "https://forge.example/org/demo/issues/7",
      ref_identity: moved,
    }).map((r) => [r.relation, r.reason]),
    [["unresolved", "contradictory"]],
  );
  // Project-less row on another path triggers a move hold only with a present commit.
  assert.equal(
    classify(snapshot, { repo: null, ref: "PR-7", ref_identity: moved })[0]?.reason,
    "missing_proof",
  );
  assert.equal(
    classify(snapshot, { repo: null, ref: "PR-7", head: sha, ref_identity: moved })[0]?.reason,
    "move",
  );
});
