// The differential sandbox of an explicit final-review claim on the direct observation route
// (`--expected --final-review --worker-run`, no receipt): the engine call against `orch.py` on twin
// sandboxes, with changes injected at the lock boundary of the native call.
import assert from "node:assert/strict";
import {
  appendFileSync,
  chmodSync,
  existsSync,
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
   * call. The hook must run, unless `preLock` declares that the native call defers before it;
   * then the change is made after the defer, before the Python fallback. */
  inject?: { at: "beforeLock" | "insideLock"; change: (box: Sandbox) => void; preLock?: true };
};

export type Outcome = {
  kind: "answered" | "deferred";
  status: number | null;
  stdout: string;
  stderr: string;
};

const GIT_STATE = pythonRegex(String.raw`/\.git/(?:HEAD|config|packed-refs|refs/.*)$`);
const unreadable = "<unreadable>";
const read = (path: string): string => {
  try {
    return readFileSync(path, "latin1");
  } catch {
    return unreadable;
  }
};

/** Every file of the sandbox byte for byte, caches included, and Git's refs and configuration;
 * lock databases only by name and without the journal of a held lock, since taking a lock is no
 * write. */
function snapshot(box: Sandbox): Record<string, string> {
  const base = join(box.home, "..");
  return Object.fromEntries(
    [box.home, box.work].flatMap((folder) =>
      readdirSync(folder, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => join(entry.parentPath, entry.name))
        .filter((path) => !path.includes(".lock.sqlite-"))
        .filter((path) => !path.includes("/.git/") || GIT_STATE.test(path))
        .sort()
        .map((path) => [relative(base, path), path.includes(".lock.sqlite") ? "" : read(path)]),
    ),
  );
}

const KEY = pythonRegex('"idempotency_key":"([0-9a-f]{32})"', "gu");
const DIGEST = pythonRegex('"inputs":"[0-9a-f]{64}"', "gu");

/** Keys in order of first appearance: a key that two rows share keeps one label. */
function labelKeys(text: string): string {
  const labels = new Map<string, string>();
  return text.replaceAll(KEY, (_, key: string) => {
    const label = labels.get(key) ?? `K${labels.size}`;
    labels.set(key, label);
    return `"idempotency_key":"${label}"`;
  });
}

/** The files the twins must share: Git and lock contents and caches by name only, row keys by
 * their reuse pattern. A decision that names the sandbox's assets file hashes that path into the
 * gate's `inputs`, which then differs between the twins by the path alone. */
export function stateOf(box: Sandbox, namesPath = false): Record<string, string> {
  const base = join(box.home, "..");
  return Object.fromEntries(
    [box.home, box.work].flatMap((folder) =>
      readdirSync(folder, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => join(entry.parentPath, entry.name))
        .filter((path) => !path.includes("/.git/") && !path.includes(".lock.sqlite-"))
        .sort()
        .map((path) => {
          if (path.endsWith(".sqlite") || path.endsWith("-cache.json"))
            return [relative(base, path), "present"];
          const text = labelKeys(read(path));
          return [relative(base, path), namesPath ? text.replaceAll(DIGEST, '"inputs":"D"') : text];
        }),
    ),
  );
}

/** Each row a call appends carries a key no other row has. */
export function requireFreshKeys(before: string, box: Sandbox, side: string): void {
  const after = read(join(box.home, "ledger.jsonl"));
  assert.ok(after.startsWith(before), `${side} rewrote the ledger`);
  const old = new Set([...before.matchAll(KEY)].map((match) => match[1]));
  const added = [...after.slice(before.length).matchAll(KEY)].map((match) => match[1]);
  assert.equal(new Set(added).size, added.length, `${side} reuses a key among its new rows`);
  for (const key of added) assert.ok(!old.has(key), `${side} reuses an earlier row's key`);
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
  const remove = () => {
    chmodSync(base, 0o700);
    rmSync(base, { recursive: true, force: true });
  };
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

/** The native call with the row's injection, which must reach its hook unless declared pre-lock. */
function injected(spec: Spec, native: Sandbox, args: string[]) {
  let atLock: Record<string, string> | undefined;
  const fire = () => {
    if (atLock !== undefined || spec.inject === undefined) return;
    spec.inject.change(native);
    atLock = snapshot(native);
  };
  const hooks = spec.inject === undefined ? undefined : { [spec.inject.at]: fire };
  const actual = callNative(native, args, hooks);
  if (spec.inject?.preLock === true) {
    assert.equal(actual.status, "defer", "a declared pre-lock defer answered");
    assert.equal(atLock, undefined, `a declared pre-lock defer reached ${spec.inject.at}`);
  } else if (spec.inject !== undefined) {
    assert.notEqual(atLock, undefined, `${spec.inject.at} never ran: ${JSON.stringify(actual)}`);
  }
  return { actual, atLock };
}

/** Runs the call on both sides. An answer must equal the oracle's output and files; a defer must
 * write nothing. A defer after an injection is then run by Python on the native sandbox, which
 * must answer as the oracle; without one, the untouched native sandbox equals the oracle's
 * inputs byte for byte, so the oracle's run stands for that fallback. */
export function compare(spec: Spec): Outcome {
  return twins(spec, (native, oracle) => {
    const file = spec.observation !== undefined || spec.observationText !== undefined;
    const args = spec.args ?? (file ? fileArgs() : argv());
    const ledger = join(native.home, "ledger.jsonl");
    const before = snapshot(native);
    assert.deepEqual(before, snapshot(oracle), "the twins start equal");
    const start = read(ledger);
    const { actual, atLock } = injected(spec, native, args);
    spec.inject?.change(oracle);
    const oracleStart = read(join(oracle.home, "ledger.jsonl"));
    const expected = oracle.python(args);
    const answer = { status: expected.status, stdout: expected.stdout, stderr: expected.stderr };
    const namesPath = expected.stdout.includes(join(oracle.home, ".."));
    requireFreshKeys(oracleStart, oracle, "oracle");
    if (actual.status === "defer") {
      assert.deepEqual(snapshot(native), atLock ?? before, "a native defer writes nothing");
      if (spec.inject !== undefined) {
        if (atLock === undefined) spec.inject.change(native);
        const fallback = native.python(args);
        assert.deepEqual(
          [fallback.status, printed(fallback.stdout, native, oracle), fallback.stderr],
          [expected.status, expected.stdout, expected.stderr],
          "the Python fallback answers as the oracle",
        );
        assert.deepEqual(stateOf(native, namesPath), stateOf(oracle, namesPath));
      }
      return { kind: "deferred", ...answer };
    }
    assert.equal(actual.status, "handled", JSON.stringify(actual));
    assert.deepEqual(
      [actual.exitCode, actual.stdout, actual.stderr],
      [expected.status, printed(expected.stdout, oracle, native), expected.stderr],
    );
    requireFreshKeys(atLock?.["home/ledger.jsonl"] ?? start, native, "engine");
    assert.deepEqual(stateOf(native, namesPath), stateOf(oracle, namesPath));
    return { kind: "answered", ...answer };
  });
}

/** `gates` is absent when the call leaves no gates file. */
export type Seed = { rows: string; gates?: string };
const seeds = new Map<string, Seed>();
/** What Python writes when `args` runs alone on `ledger`: exactly `status`, and rows with each of
 * `events`. A real competitor's rows, to seed or inject. */
export function seed(
  args: string[],
  expect: { status: number; events: readonly string[]; ledger?: string },
): Seed {
  const key = JSON.stringify([args, expect]);
  const known = seeds.get(key);
  if (known !== undefined) return known;
  const spec = { name: "seed", ...(expect.ledger === undefined ? {} : { ledger: expect.ledger }) };
  const made = twins(spec, (box) => {
    const path = join(box.home, "ledger.jsonl");
    const start = readFileSync(path, "utf8");
    const run = box.python(args);
    assert.equal(run.status, expect.status, `seed: ${run.stdout}${run.stderr}`);
    const end = readFileSync(path, "utf8");
    assert.ok(end.startsWith(start), "seed: the ledger was rewritten");
    const rows = end.slice(start.length);
    const events = rows
      .split("\n")
      .filter(Boolean)
      .map((line) => (JSON.parse(line) as { event?: unknown }).event);
    for (const event of expect.events)
      assert.ok(events.includes(event), `seed: no ${event} row in ${JSON.stringify(events)}`);
    assert.notEqual(rows, "", "seed: no row written");
    const gates = join(box.home, "ledger.jsonl.gates.json");
    return existsSync(gates) ? { rows, gates: readFileSync(gates, "utf8") } : { rows };
  });
  seeds.set(key, made);
  return made;
}

/** Appends a seed's rows to the sandbox's ledger and installs its gates file. */
export const plant =
  ({ rows, gates }: Seed) =>
  (box: Sandbox): void => {
    appendFileSync(join(box.home, "ledger.jsonl"), rows);
    const path = join(box.home, "ledger.jsonl.gates.json");
    if (gates === undefined) rmSync(path, { force: true });
    else writeFileSync(path, gates);
  };

/** Appends `rows` to the sandbox's ledger. */
export const append =
  (rows: string) =>
  (box: Sandbox): void =>
    appendFileSync(join(box.home, "ledger.jsonl"), rows);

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
