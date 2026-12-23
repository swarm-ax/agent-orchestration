import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { PyValueError } from "../landing/forge/errors.ts";
import { acceptedUpdate, explicitCrossFamily, PythonRaises, sameFamilyAllowed } from "./entry.ts";
import type { Row, UpdateInput, UpdatePorts } from "./entry.ts";
import { Defer } from "./report-text.ts";

const dir = mkdtempSync(join(tmpdir(), "cap-update-unit-"));
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
mkdirSync(join(dir, "home"));
const catalogPath = join(dir, "catalog.yaml");
writeFileSync(
  catalogPath,
  `models:
  - {id: alpha-one, family: alpha, scores: {high: 60}}
  - {id: alpha-two, family: alpha, scores: {high: 58}}
  - {id: beta-one, family: beta, scores: {high: 62}}
`,
);
const [A, B, C, D] = ["a", "b", "c", "d"].map((char) => char.repeat(40)) as [
  string,
  string,
  string,
  string,
];
const OPTIONS = { scoped_cross_family_requirement: false, cross_family_high_risk: false };

/** A full-rebase land row of alpha-one's update on C..D, reviewed by beta-one. */
const UPDATE: Row = {
  full_rebase: true,
  cap_decision: "land",
  ref: "PR-7",
  model: "beta-one",
  family: "beta",
  provider: "lab",
  effort: "high",
  relation: "cross-family",
  author_family: "alpha",
  implementer: "alpha-one",
  dirty: false,
  run_id: "r1",
  evidence: ["clean"],
  base: C,
  head: D,
  result: "clean",
};
const SAME: Row = {
  ...UPDATE,
  model: "alpha-two",
  family: "alpha",
  relation: "same-family",
  role: "reviewer",
};

/** `row` without `key`, as a ledger row that never recorded it. */
const without = (row: Row, key: string): Row =>
  Object.fromEntries(Object.entries(row).filter(([name]) => name !== key));

function input(rounds: Row[], extra: Partial<UpdateInput> = {}): UpdateInput {
  return {
    rounds,
    final: { base: A, head: B, cap_decision: "land" },
    base: C,
    head: D,
    item: true,
    ref: "PR-7",
    repo: "acme/app",
    ledgerPath: "/ledger.jsonl",
    required: false,
    risk: undefined,
    discovery: {},
    assets: new Map([["providers", [new Map([["id", "lab"]])]]]),
    options: OPTIONS,
    parsed: {},
    now: { ms: Date.UTC(2026, 11, 23), offsetMinutes: 0 },
    catalogPath,
    assetsPath: join(dir, "home", "assets.yaml"),
    ...extra,
  };
}

/** Hooks that admit every row unless told otherwise, and record what they were asked. */
function ports(answers: { shadow?: boolean; selected?: boolean } = {}) {
  const calls: unknown[][] = [];
  const hooks: UpdatePorts = {
    shadowMatch: (row, admitted) => (
      calls.push(["shadow", row.run_id, admitted]),
      answers.shadow ?? admitted
    ),
    selectedReview: (row) => (calls.push(["selected", row.run_id]), answers.selected ?? true),
    scopeRows: () => (calls.push(["scope"]), []),
    observeDecision: (allow) => void calls.push(["observe", allow]),
  };
  return { calls, hooks };
}

void test("explicit_cross_family: True, 1 or strict in the policy's own Review-options", () => {
  for (const value of [true, 1, "strict"])
    assert.equal(
      explicitCrossFamily({ "Review-options": { cross_family_high_risk: value } }),
      true,
    );
  for (const parsed of [
    {},
    { "Review-options": "x" },
    { "Review-options": { cross_family_high_risk: false } },
  ])
    assert.equal(explicitCrossFamily(parsed), false);
});

void test("same_family_allowed: not required, scoped, strict, explicit and the usable families", () => {
  const alpha = new Set(["alpha"]);
  const both = new Set(["alpha", "beta"]);
  const none = new Set<string>();
  assert.equal(sameFamilyAllowed(false, {}, true, none, "alpha"), true, "options unread");
  for (const scoped of [true, 1, "strict"])
    assert.equal(
      sameFamilyAllowed(
        true,
        { ...OPTIONS, scoped_cross_family_requirement: scoped },
        false,
        alpha,
        "alpha",
      ),
      false,
    );
  const strict = { ...OPTIONS, cross_family_high_risk: "strict" };
  assert.equal(sameFamilyAllowed(true, strict, false, alpha, "alpha"), true);
  assert.equal(sameFamilyAllowed(true, strict, false, both, "alpha"), false);
  assert.equal(sameFamilyAllowed(true, strict, false, alpha, undefined), false);
  assert.equal(sameFamilyAllowed(true, OPTIONS, false, both, "alpha"), true);
  assert.equal(sameFamilyAllowed(true, OPTIONS, true, both, "alpha", alpha), true);
  assert.equal(
    sameFamilyAllowed(true, OPTIONS, true, both, "alpha", none),
    true,
    "none usable elsewhere",
  );
  assert.equal(sameFamilyAllowed(true, OPTIONS, true, none, "alpha", none), false);
  assert.equal(sameFamilyAllowed(true, OPTIONS, true, both, "alpha", both), false);
  assert.equal(sameFamilyAllowed(true, OPTIONS, true, both, "alpha"), false, "offered stand in");
  assert.throws(() => sameFamilyAllowed(true, {}, false, alpha, "alpha"), PythonRaises);
});

void test("U1-U4: no round, or none a full-rebase land row for the moved range, observes a refusal", () => {
  for (const rounds of [
    [],
    [{ ...UPDATE, full_rebase: 1 }],
    [{ ...UPDATE, cap_decision: "ask" }],
    [{ ...UPDATE, base: A }],
    [{ ...UPDATE, head: B }],
  ]) {
    const { calls, hooks } = ports();
    assert.equal(acceptedUpdate(input(rounds), hooks), undefined);
    assert.deepEqual(calls, [["observe", false]]);
  }
});

void test("U5-U7: the ref, the identity admission and the selection come before the catalog", () => {
  assert.throws(() => acceptedUpdate(input([without(UPDATE, "ref")]), ports().hooks), PythonRaises);
  const legacy = ports();
  acceptedUpdate(input([{ ...UPDATE, ref: " PR-7 " }], { item: false }), legacy.hooks);
  assert.deepEqual(legacy.calls[0], ["shadow", "r1", true], "a legacy ledger compares ref keys");
  const verbatim = ports();
  acceptedUpdate(input([{ ...UPDATE, ref: " PR-7 " }]), verbatim.hooks);
  assert.deepEqual(verbatim.calls, [
    ["shadow", "r1", false],
    ["observe", false],
  ]);
  const refused = ports({ selected: false });
  assert.equal(
    acceptedUpdate(input([UPDATE], { catalogPath: join(dir, "gone.yaml") }), refused.hooks),
    undefined,
  );
  assert.deepEqual(refused.calls, [
    ["shadow", "r1", true],
    ["selected", "r1"],
    ["observe", false],
  ]);
});

void test("U8-U10: an unreadable catalog defers; an unknown implementer asks to restore it", () => {
  assert.throws(
    () => acceptedUpdate(input([UPDATE], { catalogPath: join(dir, "gone.yaml") }), ports().hooks),
    Defer,
  );
  assert.throws(
    () => acceptedUpdate(input([{ ...UPDATE, implementer: "gone-9" }]), ports().hooks),
    (error) =>
      error instanceof PyValueError &&
      error.message === "restore model 'gone-9' in the catalog and run orch.py check",
  );
  assert.throws(
    () => acceptedUpdate(input([{ ...UPDATE, implementer: 5 }]), ports().hooks),
    (error) => error instanceof PythonRaises && error.python === "AttributeError",
  );
  assert.throws(
    () => acceptedUpdate(input([without(UPDATE, "implementer")]), ports().hooks),
    (error) => error instanceof PythonRaises && error.python === "KeyError",
  );
});

void test("U11, U12: the newest qualifying update wins; the scope rows are read once the scope is known", () => {
  const older = { ...UPDATE, run_id: "r1" };
  const newer = { ...UPDATE, run_id: "r2", dirty: true };
  const { calls, hooks } = ports();
  assert.equal(acceptedUpdate(input([older, newer]), hooks), older);
  assert.deepEqual(calls, [
    ["shadow", "r2", true],
    ["selected", "r2"],
    ["scope"],
    ["shadow", "r1", true],
    ["selected", "r1"],
    ["scope"],
    ["observe", true],
  ]);
  const unscoped = ports();
  acceptedUpdate(input([older], { repo: "" }), unscoped.hooks);
  assert.ok(!unscoped.calls.some(([name]) => name === "scope"));
});

void test("U11: a same-family update qualifies only where same_family_allowed lets it", () => {
  assert.equal(acceptedUpdate(input([SAME]), ports().hooks), SAME);
  const strict = { ...OPTIONS, cross_family_high_risk: "strict" };
  assert.equal(
    acceptedUpdate(input([SAME], { required: true, options: strict }), ports().hooks),
    undefined,
  );
  const offered = { reviewDiscovery: "lab:alpha-two" };
  const only = input([SAME], { required: true, options: strict, discovery: offered });
  assert.equal(acceptedUpdate(only, ports().hooks), SAME);
});
