// Answer distinct capped runs before precheck. Ambiguous slots and range evidence defer without locks or writes.
import assert from "node:assert/strict";
import { readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { landCheckCmd } from "./entry-p9b.ts";
import { unnamedAdmission } from "./landing-admission.ts";
import { cleanRow, git, makeRepoFixture, runPy } from "./node-compositor-fixture.test.ts";

const ref = "item-7";
const ctx = {
  replay: { repo: "checkout" },
  ledgerPath: "ledger.jsonl",
  catalog: "catalog.yaml",
  hasForgeRemote: () => false,
};
const local = { repo: "orchard", ref };
const round = { ...local, event: "review-round", result: "clean" };
const implementation = { ...local, event: "implementation" };

function fixture(t: TestContext, named = false, policy = "") {
  const fx = makeRepoFixture(
    "## Orchestration\n- Land: squash merge\n" + (named ? "- Repo-name: demo\n" : "") + policy,
  );
  t.after(() => rmSync(fx.dir, { recursive: true, force: true }));
  const { repo, assets, env } = fx;
  const ledger = join(fx.dir, "state/ledger.jsonl");
  const args = ["--ref", ref, "--risk", "low", "--ledger", ledger, "--assets", assets];
  function check(rows: readonly object[] | string, reason?: string, extra: string[] = []) {
    const data =
      typeof rows === "string" ? rows : rows.map((r) => JSON.stringify(r) + "\n").join("");
    writeFileSync(ledger, data);
    const initial = readdirSync(fx.dir, { recursive: true });
    const argv = [...args, ...extra];
    const result = landCheckCmd(argv, { cwd: repo, env });
    assert.deepEqual(argv, [...args, ...extra]);
    if (reason !== undefined) {
      assert.deepEqual(result, { status: "defer", reason });
      assert.equal(readFileSync(ledger, "utf8"), data);
      assert.deepEqual(readdirSync(fx.dir, { recursive: true }), initial);
    }
    const py = runPy([...args, ...extra], repo, env);
    if (reason === undefined) assert.deepEqual(result, { status: "handled", ...py });
    return py;
  }
  return { ...fx, check };
}

void test("unnamed manual landing with local history matches the Python retry before precheck", (t) => {
  const { check } = fixture(t);
  const rows = ["select", "select-receipt", "dispatch-check", "handback-receipt"].map((event) => ({
    ...local,
    event,
  }));
  const py = check([...rows, round]);
  assert.equal(py.exitCode, 3);
  assert.ok(py.stdout.endsWith(' --repo-name "$CANONICAL_PROJECT"\n'));
  for (const field of ["blocking", "disputed_authorship", "author_conflict"])
    assert.equal(check([{ ...implementation, [field]: true }]).exitCode, 3);
});

void test("the retry command keeps the original --repo spelling", (t) => {
  const { check } = fixture(t);
  for (const spelling of [".", "./"])
    assert.ok(
      check([round], undefined, ["--repo", spelling]).stdout.includes(`--repo ${spelling} `),
    );
});

void test("guards that only Python models defer", (t) => {
  const { check } = fixture(t);
  check([{ ...round, event: "identity-correction" }], "landing identity correction");
  check([{ ...round, candidate_parent: "item-6" }], "unnamed landing identity evidence");
  for (const row of [{ result: "findings" }, { findings: ["F1"] }])
    assert.equal(check([{ ...implementation, ...row }]).exitCode, 3);
});

void test("named projects keep the clean review path", (t) => {
  const { check, base, head } = fixture(t, true);
  assert.equal(check([cleanRow(ref, base, head, "review")]).exitCode, 0);
});

void test("H4 ranges, capped unresolved rounds and unfamiliar rows match or defer without effects", (t) => {
  const { check, base, head } = fixture(t);
  check([cleanRow(ref, base, head, "review")], "unnamed landing range evidence");
  check([{ ...implementation, base, head }], "unnamed landing range evidence");
  const rounds = [1, 2, 3].map((i) => ({ ...round, run_id: "run-" + String(i) }));
  const single = check(rounds);
  assert.equal(single.exitCode, 3);
  assert.ok(single.stdout.includes('--repo-name "$CANONICAL_PROJECT"'), single.stdout);
  const twoProjects = [
    { ...round, repo: "orchard", run_id: "run-1" },
    { ...round, repo: "grove", run_id: "run-2" },
    { ...round, repo: "orchard", run_id: "run-3" },
  ];
  assert.equal(check(twoProjects).exitCode, 3);
  const dup = [
    { ...round, run_id: "same" },
    { ...round, run_id: "same" },
    { ...round, run_id: "other" },
  ];
  assert.equal(check(dup, "unnamed landing spend limit").exitCode, 3);
  check([{ ...round, ref_identity: { version: 2 } }], "unnamed landing identity format");
  check([{ ...round, event: "other" }], "unnamed landing row format");
  check("{bad json}\n", "malformed ledger row");
});

void test("transfers remain with Python", (t) => {
  const { check, assets } = fixture(t);
  writeFileSync(assets, "preferences:\n  review:\n    repo_transfers:\n      old: new\n");
  check([round], "preferences.review.repo_transfers requires Python");
});

void test("only ordinary implementations remain exempt, verified candidates defer", () => {
  const entry = (event: string) => [0, new Map(Object.entries({ ...local, event }))] as const;
  const ignored = ["implementation", "gate", "usage", "quota-sample"].map(entry);
  assert.equal(
    unnamedAdmission({ ref }, ignored, 3, () => undefined, ctx),
    null,
  );
  assert.throws(() => unnamedAdmission({ ref }, [entry("select")], 3, () => "verified", ctx), {
    message: "verified landing project",
  });
});

void test("only a read-only plan admits a numbered forge ref, and only without related rows", () => {
  const forge = "github.com/org/demo#7";
  const admit = (a: Record<string, unknown>, ...refs: string[]) => {
    const rows = refs.map((r) => [0, new Map(Object.entries({ ...local, ref: r }))] as const);
    return unnamedAdmission(a, rows, 3, () => undefined, ctx);
  };
  const refused = { message: "unnamed landing ref" };
  assert.equal(admit({ ref: forge, plan: true }, "item-7"), null);
  assert.throws(() => admit({ ref: forge }), refused);
  assert.throws(() => admit({ ref: forge, plan: true, plan_ref: "item-7" }), refused);
  for (const other of ["#7", "demo#7", " " + forge])
    assert.throws(() => admit({ ref: other, plan: true }), refused, other);
  for (const spelled of [forge, "PR-7", "#7", "7", "github.com-org-demo#7", "pr 7"])
    assert.throws(() => admit({ ref: forge, plan: true }, spelled), {
      message: "unnamed landing forge witness",
    });
  for (const bad of ["github.com/org/demo#07", forge + "0".repeat(48)])
    assert.throws(() => admit({ ref: bad, plan: true }), refused, bad);
});

/** As the ledger reads it: an undefined key is omitted. */
const asLedgerRow = (row: object) => JSON.parse(JSON.stringify(row)) as Record<string, string>;

void test("only a plain self identity and unlinked rows stay outside a forge witness", () => {
  const self = { version: 1, kind: "local", namespace: "orchard", local_id: ref };
  const admit = (extra: Record<string, unknown>) =>
    unnamedAdmission(
      { ref: "github.com/org/demo#7", plan: true },
      [[0, new Map(Object.entries(asLedgerRow({ ...round, ...extra })))]],
      3,
      () => undefined,
      ctx,
    );
  assert.equal(admit({ ref_identity: self, linked_issues: [] }), null);
  assert.equal(admit({ ref: null }), null);
  assert.throws(() => admit({ ref: 7 }), { message: "review row field ref is not canonical" });
  for (const extra of [
    { ref_identity: { ...self, item_id: "7" } },
    { ref_identity: { ...self, local_id: "item-9" } },
    { ref_identity: { ...self, namespace: "other" } },
    { ref_identity: null },
    { linked_issues: ["github.com/org/demo#7"] },
    { ref: null, ref_identity: self },
    {
      ref: undefined,
      ref_identity: { version: 1, kind: "local", namespace: "other", item_id: "7" },
    },
    { repo: undefined, ref_identity: { version: 1, kind: "local", local_id: ref, item_id: "7" } },
    { ref: "item%2D9" },
    { event: "identity-correction" },
  ])
    assert.throws(
      () => admit(extra),
      { message: "unnamed landing forge witness" },
      JSON.stringify(extra),
    );
});

const UNNAMED_HOLD = "name the canonical project";

function forgeFixture(t: TestContext) {
  const fx = fixture(t);
  const { repo, assets, env, base, head, dir } = fx;
  const ledger = join(dir, "state/ledger.jsonl");
  /** The engine must defer on rows that Python holds or reads differently. */
  const defers = (label: string, rows: readonly object[], target = "github.com/org/demo#7") => {
    const data = rows.map((r) => JSON.stringify(r) + "\n").join("");
    writeFileSync(ledger, data);
    const argv = ["--ref", target, "--risk", "low", "--base", base, "--head", head, "--plan"];
    argv.push("--repo-dir", ".", "--ledger", ledger, "--assets", assets);
    const d = landCheckCmd(argv, { cwd: repo, env });
    assert.equal(d.status, "defer", `${label}: ${JSON.stringify(d)}`);
    assert.equal(readFileSync(ledger, "utf8"), data, label);
    return runPy(argv, repo, env);
  };
  return { ...fx, defers };
}

const other = { repo: "other", event: "review-round", result: "findings" };

void test("a forge plan defers on any other spelling of its item", (t) => {
  const { defers } = forgeFixture(t);
  const holds = (label: string, rows: readonly object[], target?: string) => {
    const py = defers(label, rows, target);
    assert.equal(py.exitCode, 1, `${label}: ${py.stdout}${py.stderr}`);
    assert.ok(py.stdout.includes(UNNAMED_HOLD), `${label}: ${py.stdout}`);
  };
  for (const spelled of [
    "7",
    "007",
    "PR_7",
    "https://github.com/other/repo/pull/7",
    "https://github.com/other/repo/issues/7",
  ])
    holds(spelled, [{ ...other, ref: spelled }]);
  holds("zero-padded request", [{ ...other, ref: "7" }], "github.com/org/demo#07");
});

void test("a flattened forge row does not hide a co-existing spelling from a forge plan", (t) => {
  const { defers, base, head } = forgeFixture(t);
  const flat = { ...other, ref: "github.com-org-demo#7" };
  for (const spelled of ["7", "https://github.com/other/repo/pull/7"]) {
    defers(spelled, [flat, { ...other, ref: spelled }]);
    defers(`spent ${spelled}`, [
      flat,
      { ...other, ref: spelled, run_id: "r2" },
      { ...other, ref: spelled, run_id: "r3" },
    ]);
    defers(`ranged ${spelled}`, [
      flat,
      { ...other, ref: spelled, result: "clean", base, head, dirty: false },
    ]);
  }
});

void test("a forge plan defers before policy holds on a related row", (t) => {
  const { defers, assets } = forgeFixture(t);
  writeFileSync(assets, "preferences:\n  review:\n    cross_family_high_risk: bogus\n");
  const identity = { version: 1, kind: "local", namespace: "other", local_id: "item-9" };
  for (const [label, row] of [
    ["url", { ...other, ref: "https://github.com/other/repo/pull/7" }],
    ["number", { ...other, ref: "7" }],
    ["item_id", { ...other, ref: "item-9", ref_identity: { ...identity, item_id: "7" } }],
  ] as const) {
    const py = defers(label, [row]);
    assert.ok(py.stdout.includes(UNNAMED_HOLD), `${label}: ${py.stdout}${py.stderr}`);
  }
});

void test("an identity on a row without a string ref or repo is a forge witness", (t) => {
  const { defers, assets } = forgeFixture(t);
  writeFileSync(assets, "preferences:\n  review:\n    cross_family_high_risk: bogus\n");
  const identity = { version: 1, kind: "local", item_id: "7" };
  const row = { event: "review-round", result: "findings" };
  for (const [label, extra] of [
    ["omitted ref", { repo: "other", ref_identity: { ...identity, namespace: "other" } }],
    ["omitted repo", { ref: "item-9", ref_identity: { ...identity, local_id: "item-9" } }],
  ] as const) {
    const py = defers(label, [{ ...row, ...extra }]);
    assert.ok(py.stdout.includes(UNNAMED_HOLD), `${label}: ${py.stdout}${py.stderr}`);
  }
});

void test("a ranged local plan defers a forge plan before policy holds", (t) => {
  const { defers, assets, base, head } = forgeFixture(t);
  writeFileSync(assets, "preferences:\n  review:\n    cross_family_high_risk: bogus\n");
  const plan = { repo: "demo", ref: "plan-alpha", base, head };
  const py = defers("plan-alpha", [
    { ...plan, event: "implementation" },
    { ...plan, event: "review-round", result: "clean", dirty: false, run_id: "r1" },
  ]);
  assert.ok(!py.stdout.includes("cross_family_high_risk"), `${py.stdout}${py.stderr}`);
});

void test("unnamed admission uses literal true and nonempty lists for blocking evidence", (t) => {
  const { check } = fixture(t);
  for (const fields of [
    { blocking: "false" },
    { blocking: 1 },
    { findings: "F1" },
    { findings: 1 },
  ]) {
    const row = { ...implementation, ...fields };
    assert.equal(
      unnamedAdmission({ ref }, [[0, new Map(Object.entries(row))]], 3, () => undefined, ctx),
      null,
    );
    const py = check([row], "repo");
    assert.ok(!py.stdout.includes(UNNAMED_HOLD), py.stdout);
    assert.ok(
      check([{ ...implementation, ...fields, result: "FAILED" }]).stdout.includes(UNNAMED_HOLD),
    );
  }
});

void test("foreignSpendHold matches Python on untrimmed names, exempt rows, missing run_id, and suspicious repos", (t) => {
  const { check } = fixture(t);
  const trimmed = ["run-1", "run-2", "run-3"].map((run_id, i) => ({
    ...round,
    repo: i === 1 ? "orchard " : "orchard",
    run_id,
  }));
  assert.equal(check(trimmed).exitCode, 3);
  const exemptOther = [
    { ...implementation, repo: "other-project" },
    ...["run-1", "run-2", "run-3"].map((run_id) => ({ ...round, run_id })),
  ];
  assert.equal(check(exemptOther).exitCode, 3);
  const noRunId = [round, { ...round }, { ...round }];
  check(noRunId, "unnamed landing spend limit");
  const row = (r: object) => [0, new Map(Object.entries(r))] as const;
  const sameRounds = ["run-1", "run-2", "run-3"].map((run_id) => row({ ...round, run_id }));
  for (const suspicious of [
    "/tmp/work/wt-demo",
    "/tmp/work/t3-abcdef",
    "/tmp/work/.hidden",
    "/tmp/work/unknown",
    "/tmp/work/demo-12345678",
  ]) {
    assert.throws(
      () =>
        unnamedAdmission({ ref }, sameRounds, 3, () => undefined, {
          ...ctx,
          replay: { repo: suspicious },
        }),
      { message: "unnamed landing spend limit" },
      suspicious,
    );
  }
});

// Both manual and plan admissions use the original checkout for the spend hold.
// Generic retries keep their own argument source. Linked slots defer without writes.
const capped = ["one", "two", "three"].map((run_id) => ({ ...round, run_id }));
for (const mode of [[], ["--plan"]]) {
  void test("local origin and caller checkout spelling " + mode.join(" "), (t) => {
    const { repo, dir, check } = fixture(t);
    git(repo, ["remote", "set-url", "origin", join(dir, "origin.git")]);
    for (const args of [[], ["--repo", "."], ["--repo", "./"]]) {
      const result = check(capped, "unnamed landing spend limit", [...mode, ...args]);
      assert.ok(result.stdout.includes("name the canonical project"), result.stdout);
    }
    assert.ok(check(capped, undefined, [...mode, "--repo", repo]).stdout.includes("$REVIEW_BASE"));
  });
  void test("raised risk and original spend retry " + mode.join(" "), (t) => {
    const { check, base, head } = fixture(t, false, "- Land: rebase\n");
    const spent = check(capped, undefined, mode);
    assert.ok(spent.stdout.includes("--risk low"), spent.stdout);
    const generic = check(capped, undefined, [...mode, "--base", base, "--head", head]);
    assert.ok(generic.stdout.includes("name the canonical project"), generic.stdout);
  });
}
void test("amendment links defer before counting spend", (t) => {
  const { check } = fixture(t);
  for (const key of ["amends", "amendment_of"]) {
    check(
      capped.map((r, i) => (i === 2 ? { ...r, [key]: "a".repeat(64) } : r)),
      "unnamed landing spend limit",
    );
  }
  assert.ok(check(capped).stdout.includes("$REVIEW_BASE"));
});
