// F16 against Python: ci-report-harness runs the seeded operations with the real
// `orch_landing_preflight` and recording fakes, and the TypeScript functions run the same operations
// on an identical tree with the same fakes. Outcomes, printed lines, calls (each lock's release
// included) and the final tree must match.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

import { Defer } from "../../review/report-text.ts";
import { python } from "./ci-report-harness.process.test.ts";
import type { CiOp } from "./ci-report-harness.process.test.ts";
import { operations } from "./ci-report-ops.process.test.ts";
import {
  isDict,
  isList,
  nodeStateFiles,
  PyFloat,
  PyKeyError,
  pyJsonLoads,
  PyOSError,
  reportForgeCi,
  reportGithubLandingCi,
  reportLandingForgeCi,
  reviewForgeCi,
} from "./entry.ts";
import type { Check, CiPorts, PyJson, PyObject, RollupCache } from "./entry.ts";
import { release, setup, tree } from "./markers-harness.process.test.ts";

/** A decoded value as plain JSON, so `deepEqual` ignores how each side spells it. */
function plain(value: PyJson | undefined): unknown {
  if (isList(value)) return value.map(plain);
  if (isDict(value)) return Object.fromEntries([...value].map(([key, item]) => [key, plain(item)]));
  return value === undefined ? null : value instanceof PyFloat ? value.value : value;
}

const dict = (text: string): PyObject => {
  const value = pyJsonLoads(text);
  assert.ok(isDict(value), "the generator writes dict states");
  return value;
};

/** A normalized rollup as `_normalize_checks` returns it. */
function rollup(value: unknown): Check[] | null {
  if (value === null) return null;
  assert.ok(Array.isArray(value));
  return value.map((entry: Record<string, unknown>) => ({ ...entry }) as unknown as Check);
}

/** The ports of a landing operation in `here`, recording each call as the oracle's fakes do. */
function ports(
  here: string,
  op: Extract<CiOp, { kind: "landing" }>,
  calls: unknown[][],
  out: (line: string) => void,
): CiPorts {
  const files = nodeStateFiles(here);
  const env: Record<string, string> = { HOME: here };
  if (op.limit !== null) env["AGENT_ORCHESTRATION_CI_ADVISORY_CACHE_LIMIT"] = op.limit;
  return {
    files: {
      ...files,
      readJson: (path) => {
        calls.push(["read", path]);
        return files.readJson(path);
      },
      atomicText: (path, text) => {
        calls.push(["write", path, 0o600]);
        files.atomicText(path, text);
      },
    },
    locks: {
      lock: () => assert.fail("the cache waits at most 30 s: tryLock"),
      tryLock: (path, work) => {
        calls.push(["lock", path]);
        if (op.lock !== null) throw new PyOSError(op.lock);
        try {
          return { value: work() };
        } finally {
          calls.push(["unlock", path]);
        }
      },
    },
    clock: { monotonic: () => 0, sleep: () => {} },
    env,
    full: op.full,
    out,
  };
}

/** One operation: `[outcome, stdout, calls]`, or what a defer printed. */
function typescript(here: string, op: CiOp): unknown[] | { deferred: string } {
  const calls: unknown[][] = [];
  let printed = "";
  const emit = (line: string) => (printed += line + "\n");
  let outcome: unknown[];
  try {
    if (op.kind === "report") {
      const { failures, advisories, redCi } = reportForgeCi(
        dict(op.state),
        { draftSkipsOnly: op.draftSkipsOnly, landingAdvisory: op.landingAdvisory },
        emit,
      );
      outcome = ["ok", [failures, [...advisories], redCi]];
    } else if (op.kind === "review") {
      const files = nodeStateFiles(here);
      const traced = {
        ...files,
        readJson: (path: string) => {
          calls.push(["read", path]);
          return files.readJson(path);
        },
      };
      const ci = reviewForgeCi(traced, { HOME: here }, op.path, op.ref, op.head, emit);
      outcome = ["ok", [ci.failed, ci.fixes, ci.redCi]];
    } else if (op.kind === "landing") {
      reportLandingForgeCi(ports(here, op, calls, emit), op.ledger, dict(op.state));
      outcome = ["ok", null];
    } else if (op.kind === "github") {
      const state = dict(op.state);
      const cache: RollupCache = {};
      if (op.cached !== null) {
        const [[repo, itemId], head, checks] = op.cached;
        cache.rollup = { item: { repo, itemId }, head, checks: rollup(checks) };
      }
      const item = { repo: op.item[0], itemId: op.item[1] };
      const head = state.get("head") as string;
      const set = reportGithubLandingCi(
        (asked, at, deadline) => {
          calls.push(["evidence", [asked.repo, asked.itemId], at, deadline ?? null]);
          const [checks, why] = op.evidence;
          return [rollup(checks) ?? [], why];
        },
        cache,
        item,
        head,
        op.deadline ?? undefined,
        emit,
      );
      const kept = set ?? (state.has("checks") ? plain(state.get("checks")) : "missing");
      const rolled = cache.rollup;
      assert.ok(rolled !== undefined);
      outcome = [
        "ok",
        [kept, [[rolled.item.repo, rolled.item.itemId], rolled.head, rolled.checks]],
      ];
    } else assert.fail(op.kind);
  } catch (error) {
    if (error instanceof Defer) return { deferred: printed };
    assert.ok(error instanceof PyKeyError, `unexpected ${String(error)}`);
    outcome = ["raise", "KeyError", error.message];
  }
  return [outcome, printed, calls];
}

/** The first words of each kind of line, so the run proves it met every F16 row. */
const ROWS = [
  "CI at ",
  "advisory: CI failed for ",
  "has invalid required value",
  "has unknown status",
  "(required status unknown)",
  "advisory: --forge-state ignored (unreadable file",
  "advisory: --forge-state ignored (invalid JSON",
  "advisory: --forge-state ignored (expected a JSON object",
  "advisory: --forge-state ignored (no reviewed head",
  "does not match reviewed head",
  "does not match reviewed ref",
  "is not a list",
  "advisory: GitHub CI for ",
  '["write",',
  '["unlock",',
  '"KeyError"',
];

/** Whether a landing operation's lock failed, so the cache was neither read nor written. */
const lockFailed = (want: unknown): boolean => {
  const calls = (want as unknown[][])[2] as unknown[][];
  return calls.length === 1 && calls[0]?.[0] === "lock";
};

void test("seeded CI report operations match Python's outcomes, output, calls and tree (F16)", (t) => {
  const parent = mkdtempSync(join(resolve(tmpdir()), "ao-ci-report-"));
  try {
    const root = join(parent, "root");
    const ops = operations(617_16, 3400);
    const fresh = () => {
      release(root);
      mkdirSync(root);
    };
    fresh();
    const printed = pyJsonLoads(python(ops, root));
    const expected = isList(printed) ? printed.map(plain) : [];
    const pythonTree = tree(root);
    fresh();
    const seen = new Set<string>();
    // A directory where TypeScript deferred holds another cache, so its later operations defer too.
    const tainted = new Set<string>();
    let [deferred, parsed] = [0, 0];
    for (const [index, op] of ops.entries()) {
      const here = join(root, op.dir);
      mkdirSync(here, { recursive: true });
      if (op.kind === "setup") {
        const [name = "", ...args] = op.args;
        setup(here, name, ...args);
        continue;
      }
      parsed += 1;
      if (tainted.has(op.dir)) {
        deferred += 1;
        continue;
      }
      const got = typescript(here, op);
      const want = expected[index];
      if (!Array.isArray(got)) {
        // #1646 F1: a defer prints nothing, so Python's run of it prints each line once.
        assert.equal(got.deferred, "", `op ${index} deferred after output: ${JSON.stringify(op)}`);
        tainted.add(op.dir);
        deferred += 1;
        continue;
      }
      assert.deepEqual(got, want, `op ${index}: ${JSON.stringify(op)}`);
      const text = JSON.stringify(want);
      for (const row of ROWS) if (text.includes(row)) seen.add(row);
      if (op.kind === "landing" && lockFailed(want)) seen.add("lock failed");
    }
    const kept = (entries: Record<string, string>) =>
      Object.fromEntries(
        Object.entries(entries).filter(([path]) => !tainted.has(path.split("/")[1] ?? "")),
      );
    assert.deepEqual(kept(tree(root)), kept(pythonTree));
    assert.ok(parsed >= 3000, `parsed ${parsed}`);
    assert.ok(deferred < parsed * 0.05, `deferred ${deferred}`);
    t.diagnostic(`deferred ${deferred} of ${parsed}`);
    for (const row of [...ROWS, "lock failed"]) assert.ok(seen.has(row), row);
  } finally {
    release(parent);
  }
});
