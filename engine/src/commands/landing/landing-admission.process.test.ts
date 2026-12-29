import assert from "node:assert/strict";
import { readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { landCheckCmd } from "./entry-p9b.ts";
import { unnamedAdmission } from "./landing-admission.ts";
import { cleanRow, makeRepoFixture, runPy } from "./node-compositor-fixture.test.ts";

const ref = "item-7";
const local = { repo: "orchard", ref };
const round = { ...local, event: "review-round", result: "clean" };
const implementation = { ...local, event: "implementation" };

function fixture(t: TestContext, named = false) {
  const fx = makeRepoFixture(
    "## Orchestration\n- Land: squash merge\n" + (named ? "- Repo-name: demo\n" : ""),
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
  check([{ ...implementation, blocking: "false" }], "landing blocking format");
  check([{ ...round, event: "identity-correction" }], "landing identity correction");
  check([{ ...round, candidate_parent: "item-6" }], "unnamed landing identity evidence");
  for (const row of [{ result: "findings" }, { findings: ["F1"] }])
    assert.equal(check([{ ...implementation, ...row }]).exitCode, 3);
});

void test("named projects keep the clean review path", (t) => {
  const { check, base, head } = fixture(t, true);
  assert.equal(check([cleanRow(ref, base, head, "review")]).exitCode, 0);
});

void test("H4 ranges, capped unresolved rounds and unfamiliar rows defer without effects", (t) => {
  const { check, base, head } = fixture(t);
  check([cleanRow(ref, base, head, "review")], "unnamed landing range evidence");
  check([{ ...implementation, base, head }], "unnamed landing range evidence");
  const rounds = [1, 2, 3].map((i) => ({ ...round, run_id: "run-" + String(i) }));
  assert.equal(check(rounds, "unnamed landing spend limit").exitCode, 3);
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
    unnamedAdmission({ ref }, ignored, 3, () => undefined),
    null,
  );
  assert.throws(() => unnamedAdmission({ ref }, [entry("select")], 3, () => "verified"), {
    message: "verified landing project",
  });
});

void test("only a read-only plan admits a numbered forge ref, and only without related rows", () => {
  const forge = "github.com/org/demo#7";
  const admit = (a: Record<string, unknown>, ...refs: string[]) => {
    const rows = refs.map((r) => [0, new Map(Object.entries({ ...local, ref: r }))] as const);
    return unnamedAdmission(a, rows, 3, () => undefined);
  };
  const refused = { message: "unnamed landing ref" };
  assert.equal(admit({ ref: forge, plan: true }, "item-7"), null);
  assert.throws(() => admit({ ref: forge }), refused);
  assert.throws(() => admit({ ref: forge, plan: true, plan_ref: "item-7" }), refused);
  for (const other of ["#7", "PR-7", "demo#7", " " + forge])
    assert.throws(() => admit({ ref: other, plan: true }), refused, other);
  for (const spelled of [forge, "PR-7", "#7"])
    assert.throws(() => admit({ ref: forge, plan: true }, spelled), {
      message: "unnamed landing ref spelling",
    });
});
