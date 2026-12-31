// Red tests for native plan receipt publication (#3414 slice 3).
// Ledger rows arrive at two points that the static plan fixtures cannot reach: while the command
// waits for the reviews lock, and between the approval decision and the receipt.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";

import { pythonRegex } from "../../parity/regex.ts";
import { tryLockDb } from "../shared/lock-db.ts";
import { landCheckCmd } from "./entry-p9b.ts";
import { cleanRow, github, makeRepoFixture, runPy } from "./node-compositor-fixture.test.ts";

const SCRIPTS = resolve(import.meta.dirname, "../../../../skills/agent-orchestration/scripts");
const target = "github.com/org/demo#7";
// `plan-x` already publishes natively, so these cases reach the lock on the native route.
const label = "plan-x";
const STALE = "existing";
const RUN_FIELDS = pythonRegex(String.raw`"(ts|idempotency_key)":"[^"]*"`, "g");

type Row = Readonly<Record<string, unknown>>;

function fixture(t: TestContext) {
  const fx = makeRepoFixture("## Orchestration\n- Repo-name: demo\n- Land: squash merge\n");
  const { dir, repo, assets, base, head } = fx;
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const [bin, work, calls] = [join(dir, "bin"), join(dir, "work"), join(dir, "calls")];
  // `next` holds the rows still to arrive. Its rename to `done` proves that they did.
  const [next, done] = [join(dir, "next"), join(dir, "done")];
  mkdirSync(bin);
  const env = {
    ...github({ ...fx, bin, calls }, false, true),
    AO_NO_DAEMON: "1",
    LANG: "C.UTF-8",
  };
  writeFileSync(assets, "  landing:\n    merge_queue: off\n", { flag: "a" });
  const [ledger, receipt] = [join(work, "ledger.jsonl"), join(work, "receipt")];
  const lock = ledger + ".reviews.lock.sqlite";
  const args = ["--ref", target, "--target", target, "--repo", repo, "--risk", "low"];
  args.push("--ledger", ledger, "--assets", assets, "--write-receipt", receipt);
  args.push("--adapter", "github", "--plan-ref", label);

  const ref_identity = { kind: "local", version: 1, namespace: "demo", local_id: label };
  const common = { repo: "demo", ref: label, ref_identity };
  const author = { event: "implementation", role: "implementer", model: "gpt-5.4" };
  const implementation = { ...common, ...author, base, head };
  const review = { ...cleanRow(label, base, head, "r"), ...common };
  const start: readonly Row[] = [implementation, review];
  const dump = (rows: readonly Row[]) => rows.map((row) => JSON.stringify(row) + "\n").join("");

  const reset = (arriving: readonly Row[]) => {
    for (const path of [work, next, done]) rmSync(path, { recursive: true, force: true });
    mkdirSync(work);
    writeFileSync(calls, "");
    writeFileSync(receipt, STALE);
    writeFileSync(lock, "", { mode: 0o600 });
    writeFileSync(ledger, dump(start));
    writeFileSync(next, dump(arriving));
  };
  // Gate rows carry the run's time and a random key; every other byte is compared.
  const files = () =>
    readdirSync(work)
      .sort()
      .filter((name) => !name.includes(".sqlite"))
      .map((name) => [
        name,
        readFileSync(join(work, name), "utf8").replaceAll(RUN_FIELDS, '"$1":""'),
      ]);
  const native = () => landCheckCmd(["land-check", ...args], { cwd: repo, env });
  const python = () => runPy(args, repo, env);
  const receiptText = () => readFileSync(receipt, "utf8");
  const forgeCalls = () => readFileSync(calls, "utf8");
  const paths = { bin, done, ledger, lock, next, repo };
  const rows = { common, implementation, review, start };
  return { ...paths, args, env, files, forgeCalls, native, python, receiptText, reset, rows };
}

type Fixture = ReturnType<typeof fixture>;

/** Replaces the ledger just before Python's first attempt at the reviews lock. */
function pythonAtLock(fx: Fixture) {
  const code = `import os, sys
scripts, lock, arriving, ledger, done = sys.argv[1:6]
sys.path.insert(0, scripts)
import orch
base = orch._sibling_module("orch_landing_base")
take = base.bounded_file_lock
def changed(core, path, *args, **kwargs):
    if path == lock and os.path.exists(arriving):
        with open(arriving, "rb") as source, open(ledger, "wb") as out:
            out.write(source.read())
        os.rename(arriving, done)
    return take(core, path, *args, **kwargs)
base.bounded_file_lock = changed
sys.argv = [os.path.join(scripts, "orch.py"), "land-check", *sys.argv[6:]]
sys.exit(orch.main())
`;
  const argv = ["-c", code, SCRIPTS, fx.lock, fx.next, fx.ledger, fx.done, ...fx.args];
  const options = { cwd: fx.repo, encoding: "utf8", timeout: 40_000 } as const;
  const res = spawnSync("python3", argv, { ...options, env: { ...fx.env, AO_ENGINE: "python" } });
  return { exitCode: res.status, stdout: res.stdout, stderr: res.stderr };
}

/** Holds the reviews lock until the engine waits for it, then replaces the ledger and releases it. */
function nativeAtLock(t: TestContext, fx: Fixture) {
  const held = tryLockDb(fx.lock);
  assert.ok(held, "the test could not take the reviews lock");
  const wait = t.mock.method(Atomics, "wait", () => {
    if (existsSync(fx.next)) {
      writeFileSync(fx.ledger, readFileSync(fx.next));
      renameSync(fx.next, fx.done);
      held.release();
    }
    return "timed-out";
  });
  try {
    return fx.native();
  } finally {
    wait.mock.restore();
    if (existsSync(fx.next)) held.release();
  }
}

// None of these depends on the pending ruling: the rows precede the first locked read, so the
// architect's existing rule applies. After the lock, finish natively and match Python.
for (const [name, arriving, code] of [
  ["nothing new (control)", ({ start }) => start, 0],
  [
    "a blocking review cap (control, already native)",
    ({ common, start }) => [...start, { ...common, event: "review-cap", decision: "ask" }],
    3,
  ],
  [
    "authorship that disqualifies the reviewer",
    ({ common, start }) => [
      ...start,
      { ...common, event: "complete", role: "implementer", worker_run: "r" },
    ],
    3,
  ],
  [
    "an older dirty round",
    ({ review, start }) => [{ ...review, run_id: "old", dirty: true }, ...start],
    0,
  ],
  [
    "a later unbound round",
    ({ review, start }) => [...start, { ...review, run_id: "old", base: null }],
    3,
  ],
  [
    "a row with an unknown identity",
    ({ start }) => {
      const unknown = { version: 1, kind: "unverified", item_kind: "unknown", item_id: "7" };
      const ref_identity = { ...unknown, claim: "" };
      return [...start, { event: "report", repo: "demo", ref: "7", ref_identity }];
    },
    0,
  ],
  ["the removal of the reviewed plan", () => [], 3],
] as const satisfies readonly (readonly [
  string,
  (rows: Fixture["rows"]) => readonly Row[],
  number,
])[]) {
  void test(`plan publication finishes natively after the lock: ${name}`, (t) => {
    const fx = fixture(t);
    const rows = arriving(fx.rows);
    fx.reset(rows);
    const oracle = pythonAtLock(fx);
    assert.ok(existsSync(fx.done), "the rows did not reach Python at the lock");
    assert.equal(oracle.exitCode, code, oracle.stdout + oracle.stderr);
    assert.equal(fx.receiptText() !== STALE, code === 0);
    const expected = { calls: fx.forgeCalls(), files: fx.files() };

    fx.reset(rows);
    const direct = nativeAtLock(t, fx);
    assert.ok(existsSync(fx.done), "the rows did not reach the engine at the lock");
    assert.notEqual(direct.status, "defer", "handoff after the lock: " + JSON.stringify(direct));
    assert.deepEqual(direct, { status: "handled", ...oracle });
    assert.deepEqual({ calls: fx.forgeCalls(), files: fx.files() }, expected);
  });
}

/**
 * Appends the rows during the receipt's policy read, the first `ls-tree` once the reviews lock
 * exists and is free. The approval is already computed, and a real writer could take the lock here.
 */
function appendBeforeReceipt(fx: Fixture) {
  rmSync(fx.lock, { force: true });
  const git = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
  const free = `import sqlite3, sys
db = sqlite3.connect(sys.argv[1], timeout=0)
db.execute("BEGIN EXCLUSIVE")
db.rollback()`;
  writeFileSync(
    join(fx.bin, "git"),
    `#!/bin/sh
case "$*" in
*ls-tree*".agents AGENTS.md"*)
  if [ -e '${fx.lock}' ] && [ -e '${fx.next}' ] && python3 -c '${free}' '${fx.lock}' 2>/dev/null; then
    cat '${fx.next}' >> '${fx.ledger}' && mv '${fx.next}' '${fx.done}'
  fi;;
esac
exec '${git}' "$@"
`,
    { mode: 0o755 },
  );
}

for (const [name, arriving] of [
  ["nothing new (control)", () => []],
  ["a blocking review cap", ({ common }) => [{ ...common, event: "review-cap", decision: "ask" }]],
  [
    "authorship that disqualifies the reviewer",
    ({ common }) => [{ ...common, event: "complete", role: "implementer", worker_run: "r" }],
  ],
] as const satisfies readonly (readonly [string, (rows: Fixture["rows"]) => readonly Row[]])[]) {
  void test(`plan publication sees rows that arrive after the decision: ${name}`, (t) => {
    const fx = fixture(t);
    const rows = arriving(fx.rows);
    fx.reset(rows);
    appendBeforeReceipt(fx);
    const direct = fx.native();
    assert.ok(existsSync(fx.done), "the rows did not arrive between the decision and the receipt");
    assert.notEqual(direct.status, "defer", "handoff after the lock: " + JSON.stringify(direct));
    const published = fx.receiptText();

    // The repeat call reads the same ledger, so it shows whether the new rows block landing.
    const repeat = fx.python();
    if (rows.length === 0) {
      assert.equal(repeat.exitCode, 0, repeat.stdout + repeat.stderr);
      assert.notEqual(published, STALE);
      return;
    }
    assert.equal(repeat.exitCode, 3, repeat.stdout + repeat.stderr);
    assert.equal(published, STALE, "a receipt was written over blocking evidence");
    // RULING (#3414, pending): assert the first call's exit code, its action text, and whether it
    // records a gate. Python's first call exits 0 and publishes, so it is no oracle for them.
  });
}
