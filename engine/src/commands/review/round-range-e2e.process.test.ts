// review-round end to end on a real range and the real reviews lock (B4g): the command reads the
// range of a temp checkout against --base as reviewed_range does, with git in the caller's
// environment, waits for the ledger's SQLite reviews lock while Python holds it, refuses an unusable
// lock with Python's action, and records ranges against known tips. It defers where git reads the checkout
// differently: replace refs, an fsmonitor or an initialized submodule in its plain `git status`, and an object
// only a promisor remote holds, which Python's git fetches (b4g-r1 F1), including a remote that is a
// promisor only by its partial clone filter (b4g-r2 F3). A deferred round leaves no lock file
// (b4g-r2 F5).
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { test } from "node:test";

import { PyValueError } from "../landing/forge/errors.ts";
import { nodeLocks } from "../landing/forge/node-locks.ts";
import { checkoutRange } from "./entry.ts";
import type { Row } from "./entry.ts";
import { Defer } from "./report-text.ts";
import {
  certified,
  clean,
  gitIn,
  namespaces,
  pr,
  pythonRange,
  rangeEnv,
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

/** `checkoutRange(env)`'s answer in the shape of Python's (see `pythonRange`), or `["defer"]`. */
function tsRange(env: Record<string, string>, cwd: string, a: Row, tip?: string): unknown {
  const printed: string[] = [];
  const print = (line: string) => void printed.push(`${line}\n`);
  try {
    return ["ok", checkoutRange(env)(cwd, a, tip, print), printed.join("")];
  } catch (error) {
    if (error instanceof PyValueError) return ["raises", error.message, printed.join("")];
    if (error instanceof Defer) return ["defer"];
    throw error;
  }
}

/** A round that defers wrote nothing: no ledger row, no reviews lock file, no certification. */
function untouched(ledger: string, stateDb?: string): void {
  assert.equal(readFileSync(ledger, "utf8"), "");
  assert.equal(lstatSync(`${ledger}.reviews.lock.sqlite`, { throwIfNoEntry: false }), undefined);
  if (stateDb !== undefined) assert.deepEqual(certified(stateDb), []);
}

/** A checkout whose fetches go through a promisor remote: a blob-less clone of `source`. */
function promisorClone(source: { readonly cwd: string }): string {
  gitIn(source.cwd, "config", "uploadpack.allowFilter", "true");
  gitIn(source.cwd, "config", "uploadpack.allowAnySHA1InWant", "true");
  const clone = `${source.cwd}-clone`;
  gitIn(
    source.cwd,
    "clone",
    "-q",
    "--filter=blob:none",
    "--single-branch",
    `file://${source.cwd}`,
    clone,
  );
  return clone;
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

void test("the round waits for the reviews lock while Python holds it, backing off from 5 to 50 ms, then records", async () => {
  const { ns, ledger, state, range } = round("e2e-lock-wait");
  const py = await holding(ledger);
  const [slept, sizes]: [number[], number[]] = [[], []];
  const sleep = (seconds: number) => {
    slept.push(seconds);
    sizes.push(readFileSync(ledger).length);
    // The fifth wait ends the holder; its lock goes with it.
    if (slept.length === 5) py.kill("SIGKILL");
    Atomics.wait(pause, 0, 0, seconds * 1000);
  };
  const got = run(ns, state, range, undefined, null, nodeLocks({ sleep }));
  if (py.exitCode === null && py.signalCode === null)
    await new Promise((done) => py.once("exit", done));
  assert.deepEqual([got.rc, got.ledger.map((row) => row.run_id)], [0, ["r1"]]);
  // 5, 10, 20, 40, then 50 ms, each with ±25 % jitter.
  const ratios = slept.map((seconds, at) => (seconds * 1000) / ([5, 10, 20, 40][at] ?? 50));
  assert.ok(
    slept.length >= 5 && ratios.every((ratio) => ratio >= 0.7499 && ratio <= 1.2501),
    JSON.stringify(slept),
  );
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

void test("a known target tip without risk rules records the range unchanged", () => {
  const { ns, state, range, head } = round("e2e-tip");
  const target = { skill: null, reviewable: true, policy: { name: "target" }, tip: head };
  const got = run(ns, { ...state, target }, range);
  assert.equal(got.rc, 0);
  assert.deepEqual(
    got.ledger.map((row) => [row.base, row.head, row.risk]),
    [[range.base, head, undefined]],
  );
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
  // GIT_DIR points git away from the checkout, so neither end of the range is found.
  const elsewhere = pythonRange(range.cwd, ns, { GIT_DIR: `${range.cwd}/no-such-git-dir` });
  const here = pythonRange(range.cwd, ns, {});
  assert.deepEqual(
    [tsRange(elsewhere.env, range.cwd, ns), tsRange(here.env, range.cwd, ns)],
    [elsewhere.answer, here.answer],
  );
  assert.deepEqual(
    [(elsewhere.answer as unknown[])[0], (here.answer as unknown[])[0]],
    ["raises", "ok"],
  );
});

void test("the round's lines reach the writer before the ledger changes, as Python printed them before its write", () => {
  const { ns, ledger, state, range } = round("e2e-lines-first");
  // The ledger's size as each line reaches the writer.
  const [sizes, out]: [number[], string[]] = [[], []];
  out.push = (...lines: string[]) => {
    sizes.push(readFileSync(ledger, "utf8").length);
    return Array.prototype.push.call(out, ...lines);
  };
  const got = run(ns, { ...state, warning: "drift" }, range, undefined, null, undefined, out);
  assert.deepEqual(
    [got.rc, [...got.out], sizes, got.ledger.length],
    [0, ["warning: drift"], [0], 1],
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

void test("replace refs defer before the reviews lock: Python's plain git status reads them (b4g-r1 F1)", () => {
  const { ns, ledger, state, range, base, head } = round("e2e-replace");
  gitIn(range.cwd, "replace", head, base);
  // Python's status reads the head through its replacement, so the round is dirty and certifies
  // nothing; the checkout's git reads no replace refs.
  const python = pythonRange(range.cwd, ns, {});
  const fields = { base, head, dirty: true, evidence: ["e2e-report"] };
  assert.deepEqual(python.answer, ["ok", fields, ""]);
  const stateDb = v4("e2e-replace.sqlite");
  assert.throws(() => run(ns, state, range, { AO_DAEMON_STATE_STORE: stateDb }), Defer);
  untouched(ledger, stateDb);
  // Python asks for the evidence before it reads the status, and reads the status only at the
  // reviewed head: neither round defers.
  const [unproven] = namespaces(range.cwd, [clean("12", "--base", base, "--head", head)]) as [Row];
  const asked = pythonRange(range.cwd, unproven, {}).answer;
  assert.deepEqual(asked, [
    "raises",
    "pass --evidence with a result label or URL, or link the review report",
    "",
  ]);
  assert.deepEqual(tsRange(rangeEnv(), range.cwd, unproven), asked);
  gitIn(range.cwd, "checkout", "-q", "--detach", base);
  const [elsewhere] = namespaces(range.cwd, [clean("12", ...ranged(base, head))]) as [Row];
  const read = pythonRange(range.cwd, elsewhere, {}).answer;
  assert.deepEqual(read, ["ok", { ...fields, dirty: false }, ""]);
  assert.deepEqual(tsRange(rangeEnv(), range.cwd, elsewhere), read);
});

void test("a configured fsmonitor defers before the status: Python's status asks it, the checkout's git never runs it", () => {
  for (const monitor of ["true", "/no/such/fsmonitor-hook"]) {
    const { ns, ledger, state, range } = round(`e2e-fsmonitor-${monitor.length}`);
    gitIn(range.cwd, "config", "core.fsmonitor", monitor);
    assert.throws(() => run(ns, state, range), Defer, monitor);
    untouched(ledger);
  }
  // git's false spellings, in any case, leave no monitor for Python's status to ask.
  for (const off of ["FALSE", "Off"]) {
    const { ns, state, range } = round(`e2e-fsmonitor-${off}`);
    gitIn(range.cwd, "config", "core.fsmonitor", off);
    const got = run(ns, state, range);
    assert.deepEqual([got.rc, got.ledger.map((row) => row.dirty)], [0, [false]], off);
  }
});

void test("an uninitialized gitlink preserves the plain Python status", () => {
  for (const mapped of [false, true]) {
    const checkout = pr(`e2e-submodule-${String(mapped)}`);
    const { cwd, base, keys } = checkout;
    mkdirSync(`${cwd}/vendor`);
    gitIn(cwd, "update-index", "--add", "--cacheinfo", `160000,${base},vendor`);
    if (mapped) {
      checkout.write(".gitmodules", '[submodule "vendor"]\n\tpath = vendor\n\turl = ./vendor\n');
      gitIn(cwd, "add", ".gitmodules");
    }
    gitIn(cwd, "commit", "-q", "-m", "vendor");
    const head = gitIn(cwd, "rev-parse", "HEAD");
    const [ns] = namespaces(cwd, [clean("12", ...ranged(base, head))]) as [Row];
    const state = stateOf(keys.repo, keys.rows[3]?.[0] ?? "");
    const expected = pythonRange(cwd, ns, {}).answer;
    assert.deepEqual(tsRange(rangeEnv(), cwd, ns), expected, String(mapped));
    const got = run(ns, state, { cwd, base, head });
    assert.deepEqual([got.rc, got.ledger.map((row) => row.dirty)], [0, [false]]);
    gitIn(cwd, "update-index", "--cacheinfo", `160000,${head},vendor`);
    const staged = pythonRange(cwd, ns, {}).answer;
    assert.equal((staged as [string, Row])[1].dirty, true);
    assert.deepEqual(tsRange(rangeEnv(), cwd, ns), staged);
    gitIn(cwd, "update-index", "--cacheinfo", `160000,${base},vendor`);
    writeFileSync(`${cwd}/AGENTS.md`, "local edit\n");
    assert.deepEqual(tsRange(rangeEnv(), cwd, ns), pythonRange(cwd, ns, {}).answer);
  }
});

for (const [setting, staged, kind, dirty] of [
  ["update = !false", false, "raises", undefined],
  ["ignore = all", true, "ok", false],
] as const) {
  void test(`an uninitialized gitlink honors .gitmodules ${setting}`, () => {
    const checkout = pr(`e2e-submodule-setting-${String(staged)}`);
    const { cwd, base, keys } = checkout;
    mkdirSync(`${cwd}/vendor`);
    checkout.write(
      ".gitmodules",
      `[submodule "vendor"]\n\tpath = vendor\n\turl = ./vendor\n\t${setting}\n`,
    );
    gitIn(cwd, "add", ".gitmodules");
    gitIn(cwd, "update-index", "--add", "--cacheinfo", `160000,${base},vendor`);
    gitIn(cwd, "commit", "-qm", "vendor");
    const head = gitIn(cwd, "rev-parse", "HEAD");
    if (staged) gitIn(cwd, "update-index", "--cacheinfo", `160000,${head},vendor`);
    const [ns] = namespaces(cwd, [clean("12", ...ranged(base, head))]) as [Row];
    const expected = pythonRange(cwd, ns, {}).answer as [string, Row];
    assert.equal(expected[0], kind);
    if (kind === "ok") assert.equal(expected[1].dirty, dirty);
    assert.deepEqual(tsRange(rangeEnv(), cwd, ns), expected);
    if (kind === "raises") {
      const state = stateOf(keys.repo, keys.rows[3]?.[0] ?? "");
      assert.equal(run(ns, state, { cwd, base, head }).rc, 1);
    }
    untouched(String(ns.ledger));
  });
}

void test("an initialized or filter-enabled submodule checkout defers without a reviews lock", () => {
  for (const configured of ["initialized", "filter"]) {
    const checkout = pr(`e2e-submodule-${configured}`);
    const { cwd, base, keys } = checkout;
    mkdirSync(`${cwd}/vendor`);
    gitIn(cwd, "update-index", "--add", "--cacheinfo", `160000,${base},vendor`);
    checkout.write(".gitmodules", '[submodule "vendor"]\n\tpath = vendor\n\turl = ./vendor\n');
    gitIn(cwd, "add", ".gitmodules");
    gitIn(cwd, "commit", "-q", "-m", "vendor");
    const head = gitIn(cwd, "rev-parse", "HEAD");
    if (configured === "initialized") {
      gitIn(`${cwd}/vendor`, "init", "-q");
    } else {
      gitIn(cwd, "config", "filter.fixture.clean", "false");
    }
    const [ns] = namespaces(cwd, [clean("12", ...ranged(base, head))]) as [Row];
    const state = stateOf(keys.repo, keys.rows[3]?.[0] ?? "");
    assert.throws(() => run(ns, state, { cwd, base, head }), Defer, configured);
    untouched(String(ns.ledger));
  }
});

void test("a commit only the promisor remote holds defers: Python's git fetches it, the checkout's never does", () => {
  const source = pr("e2e-promisor-commit");
  const branch = gitIn(source.cwd, "symbolic-ref", "--short", "HEAD");
  gitIn(source.cwd, "checkout", "-q", "-b", "side");
  source.write("side.ts", "export const s = 1;\n");
  const side = source.commit("side");
  gitIn(source.cwd, "checkout", "-q", branch);
  const clone = promisorClone(source);
  const [byHead, byDelta, misspelled] = namespaces(clone, [
    clean("12", ...ranged(source.base, side)),
    clean("12", ...ranged(source.base, source.head), "--delta-from", side),
    clean("12", ...ranged(source.base, source.head), "--delta-from", "abc"),
  ]) as [Row, Row, Row];
  // A --delta-from that is no full SHA names no commit to fetch: both refuse it alike.
  const refused = pythonRange(clone, misspelled, {}).answer;
  assert.deepEqual(tsRange(rangeEnv(), clone, misspelled), refused);
  assert.equal((refused as unknown[])[0], "raises");
  // The checkout's git first: it never fetches. Python's then fetches the side commit.
  assert.deepEqual(
    [tsRange(rangeEnv(), clone, byHead), tsRange(rangeEnv(), clone, byDelta)],
    [["defer"], ["defer"]],
  );
  const python = [pythonRange(clone, byHead, {}), pythonRange(clone, byDelta, {})];
  assert.deepEqual(
    python.map(({ answer }) => (answer as unknown[])[0]),
    ["ok", "ok"],
  );
  // Once fetched, the commit is local and both read the same range.
  assert.deepEqual(
    [tsRange(rangeEnv(), clone, byHead), tsRange(rangeEnv(), clone, byDelta)],
    python.map(({ answer }) => answer),
  );
});

void test("a remote that is a promisor only by its partial clone filter defers too: Python's git fetches through it (b4g-r2 F3)", () => {
  const source = pr("e2e-promisor-filter");
  const branch = gitIn(source.cwd, "symbolic-ref", "--short", "HEAD");
  gitIn(source.cwd, "checkout", "-q", "-b", "side");
  source.write("side.ts", "export const s = 1;\n");
  const side = source.commit("side");
  gitIn(source.cwd, "checkout", "-q", branch);
  const clone = promisorClone(source);
  gitIn(clone, "config", "--unset", "remote.origin.promisor");
  assert.equal(gitIn(clone, "config", "remote.origin.partialclonefilter"), "blob:none");
  const [ns] = namespaces(clone, [clean("12", ...ranged(source.base, side))]) as [Row];
  // The checkout's git first: it never fetches. Python's git then fetches the side commit.
  assert.deepEqual(tsRange(rangeEnv(), clone, ns), ["defer"]);
  assert.equal((pythonRange(clone, ns, {}).answer as unknown[])[0], "ok");
});

void test("a rebase or merge range Python lowers by its Unicode tables defers before the reviews lock, which leaves no lock file (b4g-r2 F5)", () => {
  for (const flag of ["--rebase-from", "--merge-from"]) {
    const { cwd, base, head, keys } = pr(`e2e-lower${flag}`);
    const [ns] = namespaces(cwd, [clean("12", ...ranged(base, head), flag, "é")]) as [Row];
    const state = stateOf(keys.repo, keys.rows[3]?.[0] ?? "");
    const out: string[] = [];
    assert.throws(
      () => run(ns, state, { cwd, base, head }, undefined, null, undefined, out),
      Defer,
    );
    assert.deepEqual(out, [], flag);
    untouched(String(ns.ledger));
  }
});

void test("a status that needs an object only the promisor remote holds defers: Python's git fetches it", () => {
  const source = pr("e2e-promisor-status");
  source.write("loose.md", Array.from({ length: 200 }, (_, line) => `${line}\n`).join(""));
  const blob = gitIn(source.cwd, "hash-object", "-w", "loose.md");
  const clone = promisorClone(source);
  // A staged rename candidate whose added side is a blob the clone does not have.
  gitIn(clone, "rm", "-q", "--cached", "README.md");
  gitIn(clone, "update-index", "--add", "--cacheinfo", `100644,${blob},moved.md`);
  const [ns] = namespaces(clone, [clean("12", ...ranged(source.base, source.head))]) as [Row];
  assert.deepEqual(tsRange(rangeEnv(), clone, ns), ["defer"]);
  const python = pythonRange(clone, ns, {});
  const fields = { base: source.base, head: source.head, dirty: true, evidence: ["e2e-report"] };
  assert.deepEqual(python.answer, ["ok", fields, ""]);
});

void test("a base at a known tip off the head's line prints Python's merge-base move, then asks for the evidence; with evidence it records the adjusted range (b4g-r1 F2, b4g-r2 F2)", () => {
  const checkout = pr("e2e-tip-merge-base");
  const { cwd, base, head, keys } = checkout;
  // The target moved on from the PR's base: its tip is a commit the head does not contain.
  const branch = gitIn(cwd, "symbolic-ref", "--short", "HEAD");
  gitIn(cwd, "checkout", "-q", "-b", "target", base);
  checkout.write("target.md", "target\n");
  const tip = checkout.commit("target");
  gitIn(cwd, "checkout", "-q", branch);
  const [ns] = namespaces(cwd, [clean("12", "--base", tip, "--head", head)]) as [Row];
  const python = pythonRange(cwd, ns, {}, tip);
  const moved = `review base: ${tip} -> ${base} (merge-base)\n`;
  const [kind, message, printed] = python.answer as [string, string, string];
  assert.deepEqual([kind, printed], ["raises", moved]);
  assert.deepEqual(tsRange(python.env, cwd, ns, tip), python.answer);
  const target = { skill: null, reviewable: true, policy: { name: "target" }, tip };
  const state = stateOf(keys.repo, keys.rows[3]?.[0] ?? "");
  const got = run(ns, { ...state, target }, { cwd, base, head });
  assert.deepEqual([got.rc, got.out, got.ledger], [1, [moved.trimEnd(), `action: ${message}`], []]);
  // With evidence the round prints the move once and records the resolved merge base.
  const [proven] = namespaces(cwd, [clean("12", ...ranged(tip, head))]) as [Row];
  assert.equal((pythonRange(cwd, proven, {}, tip).answer as string[])[2], moved);
  const recorded = run(proven, { ...state, target }, { cwd, base, head });
  assert.equal(recorded.rc, 0);
  assert.deepEqual(
    recorded.out.filter((line) => line.startsWith("review base:")),
    [moved.trimEnd()],
  );
  assert.deepEqual(
    recorded.ledger.map((row) => [row.base, row.head]),
    [[base, head]],
  );
});
