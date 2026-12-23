// F10.1-F10.17: `isBaseInvariant`, `ensureCommitsLocal` and `policyBlobOidLocal` against Python's
// real functions over seeded scripted worlds (base-ops-harness.process.test.ts): the outcome, the
// commits the checkout ends with and, without Python's git cache, every git call with its timeout.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Defer } from "../../review/report-text.ts";
import { parseForgeItem } from "../forge-item.ts";
import { baseOperations } from "./base-ops-harness.process.test.ts";
import type { BaseOp } from "./base-ops-harness.process.test.ts";
import { python, T0, world } from "./base-world-harness.process.test.ts";
import type { Call } from "./base-world-harness.process.test.ts";
import { ensureCommitsLocal, isBaseInvariant, policyBlobOidLocal } from "./entry.ts";
import type { LocalGitPorts, PyJson } from "./entry.ts";

const at = (offset: number | null) => (offset === null ? null : T0 + offset);
const json = (value: unknown): unknown => JSON.parse(JSON.stringify(value ?? null)) as unknown;

function call(ports: LocalGitPorts, op: BaseOp): unknown {
  const item = op.target === null ? undefined : parseForgeItem(op.target);
  const { timeout } = op;
  const deadline = at(op.deadline);
  if (op.kind === "invariant") {
    const c = op.check ?? {};
    const [ok, reason] = isBaseInvariant(
      ports,
      {
        repoDir: "repo",
        oldTip: c["oldTip"] as PyJson,
        newTip: c["newTip"] as PyJson,
        head: c["head"] as PyJson,
        reviewedBase: c["reviewedBase"] as PyJson,
        expectedPolicyBlob: c["expected"] as PyJson,
        livePolicyBlob: c["live"] as PyJson,
        item,
        adapter: op.adapter,
      },
      { requireExpectedPolicyBlob: op.require === true, timeout, deadline },
    );
    return [ok, reason === "" ? null : reason];
  }
  if (op.kind === "ensure") {
    const options = { prHead: op.prHead ?? null, adapter: op.adapter, timeout, deadline };
    const shas = (op.shas ?? []) as PyJson[];
    return [...ensureCommitsLocal(ports, "repo", item, shas, options)].sort();
  }
  return policyBlobOidLocal(ports, "repo", op.commit as PyJson, deadline);
}

/** `[outcome, calls, local]`, or what a defer left. */
function typescript(op: BaseOp) {
  const model = world(op.world);
  const ports: LocalGitPorts = {
    exec: model.exec,
    env: { PATH: "/usr/bin" },
    clock: model.clock,
    gitDeadline: at(op.gitDeadline),
  };
  const local = () => [...model.local].sort();
  try {
    return json([["ok", call(ports, op)], model.calls, local()]) as [unknown[], Call[], string[]];
  } catch (error) {
    if (error instanceof Defer)
      return { deferred: error.message, calls: json(model.calls) as Call[], local: local() };
    throw error;
  }
}

/** The label a row counts toward: the reason, or the kind of answer. */
function label(op: BaseOp, outcome: unknown[]): string {
  const value = outcome[1];
  if (op.kind === "invariant") return Array.isArray(value) ? String(value[1] ?? "ok") : "?";
  if (op.kind === "ensure") return Array.isArray(value) && value.length > 0 ? "fetched" : "none";
  return value === null ? "no blob" : "blob";
}

const REASONS = [
  "ok",
  "forge range changed",
  "receipt lacks a valid policy_blob_oid anchor",
  "invalid policy_blob_oid anchor",
  "target policy changed on base branch",
  "moved target commit could not be fetched",
  "target policy blob could not be verified",
  "receipt policy_blob_oid does not match original base tip",
  "target branch was force-pushed",
  "PR head is already contained in target branch",
  "wait-checks budget expired",
  "merge-base changed on target branch",
  "fetched",
  "none",
  "blob",
  "no blob",
];

void test("4,000 seeded base checks, fetches and policy reads match Python (F10.1-F10.17)", (t) => {
  const ops = baseOperations(617_66, 4000);
  const expected = python(ops);
  const seen = new Map<string, number>();
  const why = new Map<string, number>();
  let [cached, deferred] = [0, 0];
  for (const [index, op] of ops.entries()) {
    const [outcome, calls, local] = expected[index] ?? [[], [], []];
    const got = typescript(op);
    const where = `op ${index}: ${JSON.stringify(op)}`;
    if (!Array.isArray(got)) {
      // Python raises where the port defers (a commit that is not text, git output it cannot
      // decode), after the same calls and with the same commits fetched.
      assert.equal(outcome[0], "raise", `${where} deferred (${got.deferred}) where Python answers`);
      assert.deepEqual(
        [got.calls, got.local],
        op.cache ? [got.calls, local] : [calls, local],
        where,
      );
      deferred += 1;
      why.set(got.deferred, (why.get(got.deferred) ?? 0) + 1);
      continue;
    }
    if (op.cache) {
      // Python's cache saves repeated reads, so only the answer and the commits must agree.
      assert.deepEqual([got[0], got[2]], [outcome, local], where);
      cached += 1;
    } else assert.deepEqual(got, [outcome, calls, local], where);
    const key = label(op, outcome);
    seen.set(key, (seen.get(key) ?? 0) + 1);
  }
  const stats = JSON.stringify([...seen].sort(([x], [y]) => (x < y ? -1 : 1)));
  assert.deepEqual(
    REASONS.filter((reason) => !seen.has(reason)),
    [],
    stats,
  );
  assert.ok(deferred < ops.length * 0.05, `deferred ${deferred}: ${JSON.stringify([...why])}`);
  assert.ok(cached >= 500, `cached ${cached}`);
  t.diagnostic(`deferred ${deferred} ${JSON.stringify([...why])}; cached ${cached}; ${stats}`);
});
