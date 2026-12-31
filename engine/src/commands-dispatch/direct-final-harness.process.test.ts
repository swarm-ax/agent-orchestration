// The differential sandbox of an explicit final-review claim on the direct observation route
// (`--expected --final-review --worker-run`, no receipt): the engine call against `orch.py` on twin
// sandboxes, with changes injected at the lock boundary of the native call.
import assert from "node:assert/strict";
import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, relative } from "node:path";
import test from "node:test";

import { guardDefer } from "../../tooling/parity/write-guard.ts";
import { pythonRegex } from "../parity/regex.ts";
import { cleanRef } from "../projection/clean-ref.ts";
import { runDispatchCheck } from "./entry.ts";
import type { DispatchHooks, DispatchResult } from "./result.ts";
import {
  flags,
  identity,
  lines,
  pull,
  ref,
  rounds,
  sandbox,
  shasOf,
  type Checkout,
  type Fields,
  type Sandbox,
} from "./verdict-harness.process.test.ts";

export const range = shasOf();
export const RIVAL = "rival-1";

/** The pinned `review-cap` decision of the final review, unclaimed unless `over` claims it. */
export const cap = (over: Fields = {}): Fields => ({
  event: "review-cap",
  repo: "r",
  ref: cleanRef(ref),
  decision: "final-review",
  ts: "2026-03-02T10:00:00+00:00",
  ...range,
  cycle: "c".repeat(32),
  ref_identity: identity,
  host_id: "h",
  skill_version: "1.0.0",
  idempotency_key: "1".repeat(32),
  ...over,
});

/** The explicit final turn `run-1` with partial flags (no effort), changed by `over`. */
export const argv = (over: Record<string, string | null> = {}): string[] => [
  ...flags({
    "--selection": null,
    "--expected": "claude:claude-opus-5-5@high",
    "--role": "reviewer",
    "--harness": "t3",
    "--base": range.base,
    "--head": range.head,
    "--effort": null,
    ...over,
  }),
  "--final-review",
];

/** The same turn read from `observed.json` instead of the setting flags. */
export const fileArgs = (over: Record<string, string | null> = {}): string[] =>
  argv({
    "--provider": null,
    "--model": null,
    "--service-tier": null,
    "--observed": "observed.json",
    ...over,
  });

export const LOCKS = [
  "ledger.jsonl.gates.json.lock.sqlite",
  "ledger.jsonl.reviews.lock.sqlite",
  "ledger.jsonl.write.lock.sqlite",
] as const;
type Lock = (typeof LOCKS)[number];

export type Spec = {
  name: string;
  args?: string[];
  /** A JSON value written to `observed.json` in the checkout. */
  observation?: unknown;
  /** Raw text of `observed.json`, instead of `observation`. */
  observationText?: string;
  ledger?: string;
  /** The permanent lock files present before the call; all three by default. */
  locks?: readonly Lock[];
  files?: Record<string, string>;
  env?: Record<string, string>;
  /** Shapes the checkout further, after the pull request is committed. */
  prepare?: (repo: Checkout) => void;
  /** A change made inside the native call at `at` (first attempt only), and before the oracle's
   * call. A native call that defers earlier gets it after its defer, before the fallback. */
  inject?: { at: "beforeLock" | "insideLock"; change: (box: Sandbox) => void };
};

export type Outcome = {
  kind: "answered" | "deferred";
  status: number | null;
  stdout: string;
  stderr: string;
};

/** Every file of the sandbox but Git's, byte for byte (caches included); lock databases only by
 * name and without the journal of a held lock, since taking a lock is no write. */
function snapshot(box: Sandbox): Record<string, string> {
  const base = join(box.home, "..");
  return Object.fromEntries(
    [box.home, box.work].flatMap((folder) =>
      readdirSync(folder, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => join(entry.parentPath, entry.name))
        .filter((path) => !path.includes("/.git/") && !path.includes(".lock.sqlite-"))
        .sort()
        .map((path) => [
          relative(base, path),
          path.includes(".lock.sqlite") ? "" : readFileSync(path, "latin1"),
        ]),
    ),
  );
}

function harnessCase(spec: Spec) {
  const locks = spec.locks ?? LOCKS;
  const observed =
    spec.observationText ??
    (spec.observation === undefined ? undefined : JSON.stringify(spec.observation));
  return {
    name: spec.name,
    env: { AO_LEDGER_CACHE: "0", AO_OFFLINE: "1", GIT_ALLOW_PROTOCOL: "", ...spec.env },
    files: {
      "ledger.jsonl.gates.json": "{}",
      ...Object.fromEntries(locks.map((lock) => [lock, ""])),
      ...spec.files,
    },
    ledger: spec.ledger ?? lines(...rounds(3), cap()),
    prepare(repo: Checkout) {
      for (const lock of locks) chmodSync(join(repo.work, "../home", lock), 0o600);
      pull(repo);
      spec.prepare?.(repo);
      if (observed !== undefined) writeFileSync(join(repo.work, "observed.json"), observed);
    },
  };
}

/** Twin sandboxes under one temporary folder, removed after `use` (or the promise it returns). */
export function twins<T>(spec: Spec, use: (native: Sandbox, oracle: Sandbox) => T): T {
  const base = realpathSync(mkdtempSync("/tmp/dc-final-claim-"));
  const remove = () => rmSync(base, { recursive: true, force: true });
  let later = false;
  try {
    const [native, oracle] = ["a", "b"].map((side) => {
      mkdirSync(join(base, side));
      return sandbox(harnessCase(spec), join(base, side));
    });
    assert.ok(native !== undefined && oracle !== undefined);
    const result = use(native, oracle);
    if (!(result instanceof Promise)) return result;
    later = true;
    return result.finally(remove) as T;
  } finally {
    if (!later) remove();
  }
}

export function callNative(box: Sandbox, args: string[], hooks?: DispatchHooks): DispatchResult {
  return guardDefer(["dispatch-check", ...args], () =>
    runDispatchCheck(
      args,
      {
        cwd: box.cwd,
        repoRoot: box.work,
        env: box.env,
        assetsPath: box.env.AGENT_ORCHESTRATION_ASSETS,
      },
      hooks,
    ),
  );
}

const printed = (text: string, from: Sandbox, to: Sandbox): string =>
  text.replaceAll(join(from.home, ".."), join(to.home, ".."));

const DIGEST = pythonRegex('"inputs":"[0-9a-f]{64}"', "gu");
/** The harness state; a decision that names the sandbox's assets file hashes that path into the
 * gate's `inputs`, which then differs between the twins by the path alone. */
function stateOf(box: Sandbox, namesPath: boolean): Record<string, string> {
  const state = box.state();
  const gates = state["home/ledger.jsonl.gates.json"];
  if (namesPath && gates !== undefined)
    state["home/ledger.jsonl.gates.json"] = gates.replaceAll(DIGEST, '"inputs":"D"');
  return state;
}

/** Runs the call on both sides. An answer must equal the oracle's output and files; a defer must
 * write nothing, and the Python fallback on the native sandbox must then equal the oracle. */
export function compare(spec: Spec): Outcome {
  return twins(spec, (native, oracle) => {
    const file = spec.observation !== undefined || spec.observationText !== undefined;
    const args = spec.args ?? (file ? fileArgs() : argv());
    const before = snapshot(native);
    let atLock: Record<string, string> | undefined;
    const fire = () => {
      if (atLock !== undefined || spec.inject === undefined) return;
      spec.inject.change(native);
      atLock = snapshot(native);
    };
    const hooks: DispatchHooks | undefined =
      spec.inject === undefined ? undefined : { [spec.inject.at]: fire };
    const actual = callNative(native, args, hooks);
    spec.inject?.change(oracle);
    const expected = oracle.python(args);
    const answer = { status: expected.status, stdout: expected.stdout, stderr: expected.stderr };
    const namesPath = expected.stdout.includes(join(oracle.home, ".."));
    if (actual.status === "defer") {
      assert.deepEqual(snapshot(native), atLock ?? before, "a native defer writes nothing");
      if (atLock === undefined) spec.inject?.change(native);
      const fallback = native.python(args);
      assert.deepEqual(
        [fallback.status, printed(fallback.stdout, native, oracle), fallback.stderr],
        [expected.status, expected.stdout, expected.stderr],
        "the Python fallback answers as the oracle",
      );
      assert.deepEqual(stateOf(native, namesPath), stateOf(oracle, namesPath));
      return { kind: "deferred", ...answer };
    }
    assert.equal(actual.status, "handled", JSON.stringify(actual));
    assert.deepEqual(
      [actual.exitCode, actual.stdout, actual.stderr],
      [expected.status, printed(expected.stdout, oracle, native), expected.stderr],
    );
    assert.deepEqual(stateOf(native, namesPath), stateOf(oracle, namesPath));
    return { kind: "answered", ...answer };
  });
}

const rivalRowsMemo = new Map<string, string>();
/** The rows Python appends when `args` claims the slot alone: a real competitor's claim. */
export function rivalRows(args: string[], ledger?: string): string {
  const key = JSON.stringify([args, ledger]);
  const known = rivalRowsMemo.get(key);
  if (known !== undefined) return known;
  const rows = twins({ name: "rival", ...(ledger === undefined ? {} : { ledger }) }, (box) => {
    const path = join(box.home, "ledger.jsonl");
    const start = readFileSync(path, "utf8");
    const run = box.python(args);
    assert.ok(run.status === 0 || run.status === 3, run.stdout + run.stderr);
    const end = readFileSync(path, "utf8");
    assert.ok(end.startsWith(start));
    return end.slice(start.length);
  });
  rivalRowsMemo.set(key, rows);
  return rows;
}

export type Row = Spec & {
  expect: Outcome["kind"];
  /** What orch.py prints on stdout for this call. */
  oracle?: RegExp;
  exit?: number;
  /** A known divergence: the case still runs, reported as a todo instead of failing. */
  divergent?: string;
};

/** One test per row: the differential comparison, then the expected outcome. `AO_DC_TRACE=1`
 * prints each outcome, to classify a new row. */
export async function runRows(prefix: string, rows: readonly Row[]): Promise<void> {
  for (const row of rows) {
    const { expect, oracle, exit, divergent, ...spec } = row;
    await test(`${prefix}: ${row.name}`, divergent === undefined ? {} : { todo: divergent }, () => {
      const outcome = compare(spec);
      if (process.env.AO_DC_TRACE === "1")
        console.log(JSON.stringify({ name: row.name, ...outcome }));
      assert.equal(outcome.kind, expect);
      if (oracle !== undefined) assert.match(outcome.stdout, oracle);
      if (exit !== undefined) assert.equal(outcome.status, exit);
    });
  }
}

/** Appends `rows` to the sandbox's ledger. */
export const append =
  (rows: string) =>
  (box: Sandbox): void =>
    appendFileSync(join(box.home, "ledger.jsonl"), rows);

// The checks the cases rely on: twins start equal, a claim reaches the lock hook once, and the
// snapshot behind "a native defer writes nothing" sees the claim's write. Files importing this
// harness do not repeat it.
if (import.meta.main)
  void test("final claim harness: twins, lock hook and write detection", () => {
    twins({ name: "harness" }, (native, oracle) => {
      const before = snapshot(native);
      assert.deepEqual(before, snapshot(oracle));
      let reached = 0;
      const actual = callNative(native, argv(), { insideLock: () => (reached += 1) });
      assert.equal(actual.status, "handled", JSON.stringify(actual));
      assert.equal(reached, 1);
      assert.notDeepEqual(snapshot(native), before);
    });
  });
