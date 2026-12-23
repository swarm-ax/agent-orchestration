// review-round end to end on a real range and the real reviews lock (B4g): the command reads the
// range of a temp checkout against --base as reviewed_range does, with git in the caller's
// environment, waits for the ledger's SQLite reviews lock while Python holds it, refuses an unusable
// lock with Python's action, and, after the range, defers where a known target tip's High risk rules
// (`promote`) could raise the row's risk.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { lstatSync, mkdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

import { PyValueError } from "../landing/forge/errors.ts";
import { nodeLocks } from "../landing/forge/node-locks.ts";
import { checkoutRange } from "./entry.ts";
import type { Row } from "./entry.ts";
import { Defer } from "./report-text.ts";
import {
  certified,
  clean,
  namespaces,
  pr,
  pythonRange,
  ranged,
  run,
  stateOf,
  v4,
} from "./round-e2e-harness.process.test.ts";

const scripts = new URL("../../../../skills/agent-orchestration/scripts/", import.meta.url)
  .pathname;
// Python's own reviews lock for the ledger, as `_record_review` takes it.
const PYTHON_LOCK = `import sys, time
sys.path.insert(0, ${JSON.stringify(scripts)})
import orch_ledger, orch_landing_base as base
ledger = sys.argv[1]
if sys.argv[2:3] == ["hold"]:
    with base.reviews_lock(orch_ledger, ledger):
        print("held", flush=True)
        if sys.argv[3:]: time.sleep(float(sys.argv[3]))
        else: sys.stdin.read()
    print(time.time(), flush=True)
else:
    try:
        with base.reviews_lock(orch_ledger, ledger): print("held")
    except base.LandingLockUnusable: print("unusable")`;
const ACCESS = "action: restore ledger access before recording the review round";
const unavailable = (sha: string) =>
  `action: --base '${sha}': commit unavailable; point --repo-dir at a checkout containing ` +
  `'${sha}' and rerun review-round`;
const pause = new Int32Array(new SharedArrayBuffer(4));

/** A Python process that holds the ledger's reviews lock until it is killed, or for `seconds`. */
async function holding(ledger: string, ...seconds: string[]): Promise<ChildProcess> {
  const child = spawn("python3", ["-B", "-c", PYTHON_LOCK, ledger, "hold", ...seconds], {
    stdio: ["pipe", "pipe", "inherit"],
  });
  const line = await new Promise<string>((done) =>
    child.stdout.once("data", (chunk) => done(String(chunk))),
  );
  assert.equal(line, "held\n");
  return child;
}

/** One clean round of PR 12 reviewed over `base..head` in a new checkout, and its parsed argv. */
function round(name: string, ...flags: string[]) {
  const checkout = pr(name);
  const { cwd, base, head, keys } = checkout;
  const argv = clean("12", ...(flags.length > 0 ? flags : ranged(base, head)));
  const [ns] = namespaces(cwd, [argv]) as [Row];
  const ledger = String(ns.ledger);
  const state = stateOf(keys.repo, keys.rows[3]?.[0] ?? "");
  return { ...checkout, ns, ledger, state, range: { cwd, base, head } };
}

void test("the round waits for the reviews lock while Python holds it, polling every 50 ms, then records", async () => {
  const { ns, ledger, state, range } = round("e2e-lock-wait");
  const py = await holding(ledger);
  const [slept, sizes]: [number[], number[]] = [[], []];
  const sleep = (seconds: number) => {
    slept.push(seconds);
    sizes.push(readFileSync(ledger).length);
    // The third wait ends the holder; its lock goes with it.
    if (slept.length === 3) py.kill("SIGKILL");
    Atomics.wait(pause, 0, 0, seconds * 1000);
  };
  const got = run(ns, state, range, undefined, null, nodeLocks({ sleep }));
  if (py.exitCode === null && py.signalCode === null)
    await new Promise((done) => py.once("exit", done));
  assert.deepEqual([got.rc, got.ledger.map((row) => row.run_id)], [0, ["r1"]]);
  assert.ok(slept.length >= 3 && slept.every((seconds) => seconds === 0.05), JSON.stringify(slept));
  // Nothing reached the ledger while the round waited.
  assert.ok(
    sizes.every((size) => size === 0),
    JSON.stringify(sizes),
  );
});

void test("the production reviews lock waits while Python holds it, and records after Python lets go", async () => {
  const { ns, state, range, ledger } = round("e2e-lock-default");
  const py = await holding(ledger, "0.5");
  const released = new Promise<number>((done) =>
    py.stdout?.once("data", (chunk) => done(Number(String(chunk)))),
  );
  const got = run(ns, state, range);
  const finished = Date.now() / 1000;
  assert.deepEqual([got.rc, got.ledger.map((row) => row.run_id)], [0, ["r1"]]);
  // The round ends after Python's holder lets go: it waited instead of refusing or skipping the lock.
  assert.ok((await released) <= finished, String(finished));
});

void test("an unusable reviews lock refuses the round with Python's action, and nothing is written", () => {
  const { ns, ledger, state, range } = round("e2e-lock-unusable");
  mkdirSync(`${ledger}.reviews.lock.sqlite`);
  const python = spawnSync("python3", ["-B", "-c", PYTHON_LOCK, ledger], { encoding: "utf8" });
  assert.equal(python.stdout, "unusable\n", python.stderr);
  const stateDb = v4("e2e-lock-unusable.sqlite");
  const got = run(ns, state, range, { AO_DAEMON_STATE_STORE: stateDb });
  assert.deepEqual(
    [got.rc, got.out, got.warned, got.ledger, certified(stateDb)],
    [1, [ACCESS], [], [], []],
  );
});

void test("a known target tip defers after the range, before the reviews lock and the write (promote)", () => {
  const { ns, ledger, state, range, head } = round("e2e-tip");
  const target = { skill: null, reviewable: true, policy: { name: "target" }, tip: head };
  assert.throws(() => run(ns, { ...state, target }, range), Defer);
  assert.equal(readFileSync(ledger, "utf8"), "");
  const lock = lstatSync(`${ledger}.reviews.lock.sqlite`, { throwIfNoEntry: false });
  assert.equal(lock, undefined);
});

void test("a base the checkout does not have refuses the round with Python's action, and nothing is written", () => {
  const missing = "e".repeat(40);
  const { ns, state, range } = round("e2e-no-base", ...ranged(missing, "0".repeat(40)));
  const [fixed] = namespaces(range.cwd, [clean("12", ...ranged(missing, range.head))]) as [Row];
  // A missing base is told first, whether or not the head is there.
  for (const argv of [ns, fixed]) {
    const got = run(argv, state, range);
    assert.deepEqual([got.rc, got.out, got.ledger], [1, [unavailable(missing)], []]);
  }
});

void test("a known target tip still lets the range refuse a missing base first, as Python reads the range before promote", () => {
  const missing = "e".repeat(40);
  const { ns, state, range, head } = round("e2e-tip-no-base", ...ranged(missing, "0".repeat(40)));
  const target = { skill: null, reviewable: true, policy: { name: "target" }, tip: head };
  const got = run(ns, { ...state, target }, range);
  assert.deepEqual([got.rc, got.out, got.ledger], [1, [unavailable(missing)], []]);
});

void test("the range runs git in the caller's environment, as Python's git inherits it", () => {
  const { ns, range } = round("e2e-env");
  const answer = (env: Record<string, string>): unknown => {
    try {
      return ["ok", checkoutRange(env)(range.cwd, ns, undefined, () => {})];
    } catch (error) {
      if (error instanceof PyValueError) return ["raises", error.message];
      throw error;
    }
  };
  // GIT_DIR points git away from the checkout, so neither end of the range is found.
  const elsewhere = pythonRange(range.cwd, ns, { GIT_DIR: `${range.cwd}/no-such-git-dir` });
  const here = pythonRange(range.cwd, ns, {});
  assert.deepEqual([answer(elsewhere.env), answer(here.env)], [elsewhere.answer, here.answer]);
  assert.deepEqual(
    [(elsewhere.answer as unknown[])[0], (here.answer as unknown[])[0]],
    ["raises", "ok"],
  );
});

void test("a dirty checkout at the reviewed head records the round as dirty and certifies nothing", () => {
  const { ns, state, range, write } = round("e2e-dirty");
  write("src/a.ts", "export const a = 3;\n");
  const stateDb = v4("e2e-dirty.sqlite");
  const got = run(ns, state, range, { AO_DAEMON_STATE_STORE: stateDb });
  assert.deepEqual(
    [got.rc, got.ledger.map((row) => row.dirty), certified(stateDb)],
    [0, [true], []],
  );
});
