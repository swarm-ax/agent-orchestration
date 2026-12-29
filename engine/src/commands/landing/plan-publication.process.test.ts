import assert from "node:assert/strict";
import fs, { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { PROCESS_HANG_TIMEOUT_MS, spawnSync } from "../../../tooling/process-timeout.fixture.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { tryLockDb } from "../shared/lock-db.ts";
import {
  ARCHIVE,
  changeBeforeReceipt,
  fixture,
  SCRIPTS,
  STALE,
  type Fixture,
  type Row,
} from "./plan-publication-fixture.test.ts";

const HOLD_REASON = pythonRegex(String.raw`"reason": ?"review-ledger"`);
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

type Arriving = (rows: Fixture["rows"]) => readonly Row[];
const cap: Arriving = ({ common }) => [{ ...common, event: "review-cap", decision: "ask" }];
const author: Arriving = ({ common }) => [
  { ...common, event: "complete", role: "implementer", worker_run: "r" },
];
const report = (extra: Row = {}): Row => ({
  event: "report",
  repo: "demo",
  ref: "7",
  ref_identity: { version: 1, kind: "unverified", item_kind: "unknown", item_id: "7", claim: "" },
  ...extra,
});
const RETRY = "the review ledger changed during verification; rerun orch.py land-check --ref ";

/** Python approves these on the spot. The projection does not model them, so the plan holds; the
 * CLI suite runs the printed rerun, which lands. */
const RERUN = new Set(["an older dirty round", "an unverified report"]);
const AT_LOCK = [
  ["nothing new", ({ start }) => start, 0],
  [
    "a replaced implementation",
    ({ implementation, review }) => [{ ...implementation, model: "other" }, review],
    0,
  ],
  ["a blocking cap", (rows) => [...rows.start, ...cap(rows)], 3],
  ["a disqualifying author", (rows) => [...rows.start, ...author(rows)], 3],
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
  ["an unverified report", ({ start }) => [...start, report()], 0],
  ["the removal of the plan", () => [], 3],
] as const satisfies readonly (readonly [string, Arriving, number])[];

for (const [adapter, gated] of [
  ["github", false],
  ["github", true],
  ["an external adapter", false],
] as const)
  for (const [name, arriving, code] of AT_LOCK)
    void test(`${adapter} from ${gated ? "a recorded hold" : "no gate"} decides on ${name}`, (t) => {
      const fx = fixture(t, "plan-x", adapter !== "github");
      if (gated) fx.seedGate();
      const rows = arriving(fx.rows);
      fx.reset(rows);
      const oracle = pythonAtLock(fx);
      assert.ok(existsSync(fx.done), "the rows did not reach Python at the lock");
      assert.equal(oracle.exitCode, code, oracle.stdout + oracle.stderr);
      assert.equal(fx.receiptText() !== STALE, code === 0);
      const expected = { calls: fx.forgeCalls().repeat(code === 0 ? 2 : 1), files: fx.files() };

      fx.reset(rows);
      const direct = nativeAtLock(t, fx);
      assert.ok(existsSync(fx.done), "the rows did not reach the engine at the lock");
      if (!RERUN.has(name)) {
        assert.deepEqual(direct, { status: "handled", ...oracle });
        assert.deepEqual({ calls: fx.forgeCalls(), files: fx.files() }, expected);
        return;
      }
      assert.ok(direct.status === "handled" && direct.exitCode === 3, JSON.stringify(direct));
      assert.ok(direct.stdout.startsWith("action: hold landing; " + RETRY), direct.stdout);
      assert.equal(fx.receiptText(), STALE);
    });

void test("a Unicode label defers before any effect", (t) => {
  const fx = fixture(t, "t\u00e2che");
  fx.reset([]);
  rmSync(fx.lock);
  const before = fx.files();
  assert.deepEqual(fx.native(), { status: "defer", reason: "plan transfer argument shape" });
  assert.deepEqual(fx.files(), before);
  assert.ok(!existsSync(fx.lock));
});

for (const [name, arriving] of [
  [
    "a report at the cap",
    ({ review, start }) => [
      ...start,
      { ...review, run_id: "r2" },
      { ...review, run_id: "r3" },
      report(),
    ],
  ],
  ["a report with a finding", ({ start }) => [...start, report({ blocking: true })]],
  [
    "a latest dirty round",
    ({ review, start }) => [...start, { ...review, run_id: "n", dirty: true }],
  ],
  [
    "a dirty round with findings",
    ({ review, start }) => [
      { ...review, run_id: "old", dirty: true, result: "findings" },
      ...start,
    ],
  ],
  [
    "only an unbound round",
    ({ implementation, review }) => [implementation, { ...review, base: null }],
  ],
  [
    "an identity correction",
    ({ start }) => [...start, { event: "identity-correction", repo: "demo" }],
  ],
] as const satisfies readonly (readonly [string, Arriving])[]) {
  void test(`unsupported evidence at the lock holds natively: ${name}`, (t) => {
    const fx = fixture(t);
    fx.reset(arriving(fx.rows));
    const direct = nativeAtLock(t, fx);
    assert.ok(existsSync(fx.done));
    assert.ok(direct.status === "handled" && direct.exitCode === 3, JSON.stringify(direct));
    assert.ok(direct.stdout.startsWith("action: hold landing; " + RETRY), direct.stdout);
    assert.equal(fx.receiptText(), STALE);
  });
}

for (const external of [false, true])
  for (const [name, arriving, change, code, text] of [
    ["nothing new", () => [], "append", 0, "pass the receipt"],
    ["the same review again", ({ review }) => [review], "append", 0, "pass the receipt"],
    ["a rewrite with the same rows", ({ start }) => start, "replace", 0, "pass the receipt"],
    ["a blocking cap", cap, "append", 3, "review-round --cap"],
    [
      "two blocking caps",
      (rows) => [...cap(rows), ...cap(rows)],
      "append",
      3,
      "review-round --cap",
    ],
    ["a disqualifying author", author, "append", 3, "obtain an independent review"],
    ["the removal of the plan", () => [], "replace", 3, "is not the one plan reviewed"],
    ["a rotation", ({ review }) => [review], "rotate", 0, "pass the receipt"],
    ["a cap after a rotation", cap, "rotate", 3, "review-round --cap"],
    [
      "a second change that changes nothing",
      ({ review }) => [review, review],
      "twice",
      0,
      "pass the receipt",
    ],
    [
      "a cap in a second change",
      (rows) => [rows.review, ...cap(rows)],
      "twice",
      3,
      "review-round --cap",
    ],
  ] as const satisfies readonly (readonly [
    string,
    Arriving,
    "append" | "replace" | "rotate" | "twice",
    number,
    string,
  ])[]) {
    void test(`a plan decides again after the approval: ${name}${external ? " for an external adapter" : ""}`, (t) => {
      const fx = fixture(t, "plan-x", external);
      const rows = arriving(fx.rows);
      fx.reset(rows);
      changeBeforeReceipt(fx, change);
      const late = fx.python();
      assert.ok(existsSync(fx.done), "the rows did not arrive before Python's receipt");
      assert.equal(late.exitCode, 0, late.stdout + late.stderr);
      assert.notEqual(fx.receiptText(), STALE);
      fx.reset(rows);
      rmSync(fx.lock);
      const direct = fx.native();
      assert.ok(direct.status === "handled" && direct.exitCode === code, JSON.stringify(direct));
      if (external) assert.ok(fx.adapterCalls().length > 0, "external adapter was not invoked");
      assert.equal(fx.receiptText() === STALE, code === 3);
      const first = { calls: fx.forgeCalls(), files: fx.files() };
      assert.ok(existsSync(fx.done), "the rows did not arrive before the receipt");
      rmSync(join(fx.bin, "git"));
      assert.ok(!existsSync(fx.next), "a change did not arrive");
      fx.reset([], change === "replace" ? rows : [...fx.rows.start, ...rows]);
      if (change === "rotate") {
        fx.reset(rows);
        renameSync(fx.ledger, fx.ledger + ARCHIVE);
        renameSync(fx.next, fx.ledger);
      }
      const oracle = fx.python();
      assert.equal(oracle.exitCode, code, oracle.stdout + oracle.stderr);
      assert.ok(oracle.stdout.includes(text), oracle.stdout);
      assert.equal(oracle.stderr, "");
      assert.deepEqual(direct, { status: "handled", ...oracle });
      assert.deepEqual(first, {
        calls: fx.forgeCalls().repeat(code === 0 ? 2 : 1),
        files: fx.files(),
      });
    });
  }

for (const external of [false, true])
  void test(`a ledger rewritten with the same bytes before every receipt also stops${external ? " for an external adapter" : ""}`, (t) => {
    const fx = fixture(t, "plan-x", external);
    fx.reset([]);
    rmSync(fx.lock);
    fx.onSecondRead(`echo x >> '${fx.done}'; cp '${fx.ledger}' '${fx.ledger}.new'
[ $(wc -l < '${fx.done}') -gt 12 ] || mv '${fx.ledger}.new' '${fx.ledger}'`);
    const result = fx.native();
    assert.ok(result.status === "handled" && result.exitCode === 3, JSON.stringify(result));
    if (external) assert.ok(fx.adapterCalls().length > 0, "external adapter was not invoked");
    assert.ok(result.stdout.includes("review ledger changed continuously"), result.stdout);
    assert.equal(readFileSync(fx.done, "utf8").split("\n").length - 1, 8);
    assert.equal(fx.receiptText(), STALE);
  });

for (const external of [false, true])
  void test(`a ledger that never settles holds after eight decisions${external ? " for an external adapter" : ""}`, (t) => {
    const fx = fixture(t, "plan-x", external);
    fx.reset([fx.rows.review]);
    changeBeforeReceipt(fx, "churn");
    const result = fx.native();
    assert.ok(result.status === "handled" && result.exitCode === 3, JSON.stringify(result));
    if (external) assert.ok(fx.adapterCalls().length > 0, "external adapter was not invoked");
    assert.match(
      result.stdout,
      pythonRegex("review ledger changed continuously; rerun orch.py land-check .*--write-receipt"),
    );
    assert.equal(readFileSync(fx.done, "utf8").split("\n").length - 1, 8);
    assert.equal(fx.receiptText(), STALE);
  });

for (const external of [false, true])
  void test(`a busy reviews lock holds as Python does${external ? " for an external adapter" : ""}`, (t) => {
    const fx = fixture(t, "plan-x", external);
    const env = { AO_REVIEWS_LOCK_TIMEOUT_MS: "50" };
    const busy = <T>(run: () => T): T => {
      fx.reset([]);
      const held = tryLockDb(fx.lock);
      assert.ok(held);
      try {
        return run();
      } finally {
        held.release();
      }
    };
    const oracle = busy(() => fx.python(env));
    const wait = `wait for the orch process holding ${fx.lock}, then rerun; the lock stayed busy`;
    assert.deepEqual(oracle, {
      exitCode: 3,
      stdout: `action: hold landing; ${wait}\n`,
      stderr: "",
    });
    const expected = fx.files();
    const direct = busy(() => fx.native({ env }));
    assert.deepEqual(direct, { status: "handled", ...oracle });
    assert.deepEqual(fx.files(), expected);
    assert.match(readFileSync(fx.ledger + ".gates.json", "utf8"), HOLD_REASON);
    assert.equal(fx.receiptText(), STALE);
  });

void test("a spent wait-checks deadline holds on the pending checks", (t) => {
  const fx = fixture(t);
  fx.reset([]);
  const held = tryLockDb(fx.lock);
  assert.ok(held);
  t.after(() => held.release());
  let now = 100_000;
  t.mock.method(globalThis.performance, "now", () => now);
  t.mock.method(Atomics, "wait", (...wait: Parameters<typeof Atomics.wait>) => {
    now += wait[3] ?? 0;
    return "timed-out";
  });
  const direct = fx.native({ private: { _wait_checks_deadline: 102 } });
  const stdout = "action: hold landing; wait-checks budget expired\n";
  assert.deepEqual(direct, { status: "handled", exitCode: 3, stdout, stderr: "" });
  assert.match(
    readFileSync(fx.ledger + ".gates.json", "utf8"),
    pythonRegex(String.raw`"reason": ?"checks-pending"`),
  );
  assert.equal(fx.receiptText(), STALE);
});

for (const external of [false, true])
  void test(`a live tip that moved before the receipt holds${external ? " for an external adapter" : ""}`, (t) => {
    const fx = fixture(t, "plan-x", external);
    fx.reset([]);
    rmSync(fx.lock);
    const { base, head } = fx.rows.implementation as Readonly<Record<"base" | "head", string>>;
    const file = external ? fx.answer : join(fx.bin, "gh");
    fx.onSecondRead(`sed -i 's/${head}/${base}/' '${file}' && mv '${fx.next}' '${fx.done}'`);
    const result = fx.native();
    assert.ok(existsSync(fx.done));
    assert.ok(result.status === "handled" && result.exitCode === 3, JSON.stringify(result));
    assert.ok(
      result.stdout.startsWith(
        "action: hold landing; the target, range, checkout or landing policy changed during verification; rerun orch.py land-check ",
      ),
      result.stdout,
    );
    assert.equal(fx.receiptText(), STALE);
    assert.match(readFileSync(fx.ledger + ".gates.json", "utf8"), HOLD_REASON);
  });

for (const external of [false, true])
  void test(`the receipt replaces the old one once, under both locks, with just the final Git probe${external ? " for an external adapter" : ""}`, (t) => {
    const fx = fixture(t, "plan-x", external);
    fx.reset([]);
    // Every git and forge command reports whether the ledger writer lock was free when it ran.
    const log = join(fx.work, "../commands");
    const probe = `import sqlite3, sys, json
try:
    db = sqlite3.connect(sys.argv[1], timeout=0)
    db.execute("BEGIN EXCLUSIVE")
    db.rollback()
    print("free")
except sqlite3.Error:
    try:
        other = sqlite3.connect(sys.argv[2], timeout=0)
        other.execute("BEGIN EXCLUSIVE")
        print("writer-only")
    except sqlite3.Error:
        print(json.dumps(sys.argv[3:]))`;
    const write = fx.ledger + ".write.lock.sqlite";
    const check = `[ ! -e '${write}' ] || python3 -c '${probe}' '${write}' '${fx.lock}' "$@" >> '${log}'`;
    writeFileSync(write, "", { mode: 0o600 });
    writeFileSync(join(fx.bin, "git"), `#!/bin/sh\n${check}\nPATH="\${PATH#*:}" exec git "$@"\n`, {
      mode: 0o755,
    });
    if (external) {
      const adapter = join(fx.work, "../adapter");
      const pyCheck = `if os.path.exists(${JSON.stringify(write)}):
    import sqlite3
    try:
        db = sqlite3.connect(${JSON.stringify(write)}, timeout=0)
        db.execute("BEGIN EXCLUSIVE")
        db.rollback()
        open(${JSON.stringify(log)}, "a").write("adapter:free\\n")
    except sqlite3.Error:
        open(${JSON.stringify(log)}, "a").write("adapter:held\\n")\n`;
      const source = readFileSync(adapter, "utf8");
      const patched = source.replace(
        "req = json.load(sys.stdin)\n",
        `req = json.load(sys.stdin)\n${pyCheck}`,
      );
      assert.notEqual(patched, source, "adapter lock probe injection did not match");
      writeFileSync(adapter, patched);
    } else {
      const gh = join(fx.bin, "gh");
      writeFileSync(gh, readFileSync(gh, "utf8").replace("#!/bin/sh\n", `#!/bin/sh\n${check}\n`));
    }
    const { renameSync: rename } = fs;
    const held = (path: string): boolean => {
      const lock = tryLockDb(path);
      lock?.release();
      return !lock;
    };
    const locks: boolean[][] = [];
    const renamed = t.mock.method(fs, "renameSync", (...args: Parameters<typeof rename>) => {
      if (args[1] === fx.receipt) {
        locks.push([held(fx.lock), held(write)]);
        fs.appendFileSync(log, "rename\n");
      }
      rename(...args);
    });
    const wait = t.mock.method(Atomics, "wait", () => "timed-out");
    syncBuiltinESMExports();
    try {
      const result = fx.native();
      assert.ok(result.status === "handled" && result.exitCode === 0, JSON.stringify(result));
    } finally {
      renamed.mock.restore();
      syncBuiltinESMExports();
    }
    assert.deepEqual(locks, [[true, true]]);
    assert.equal(wait.mock.callCount(), 0);
    const commands = readFileSync(log, "utf8").trim().split("\n");
    assert.ok(commands.length > 10);
    if (external) {
      assert.ok(
        commands.some((state) => state.startsWith("adapter:")),
        "external adapter did not log a lock probe",
      );
    }
    const trace = commands.filter((state) => state !== "free" && state !== "adapter:free");
    assert.equal(trace.length, 2);
    assert.deepEqual(JSON.parse(trace[0] ?? ""), [
      "--no-replace-objects",
      "-c",
      "core.fsmonitor=false",
      "-c",
      "core.hooksPath=/dev/null",
      "rev-parse",
      "--verify",
      "--quiet",
      "--end-of-options",
      "refs/remotes/origin/main^{commit}",
    ]);
    assert.deepEqual(commands.slice(-2), [trace[0], "rename"]);
  });

void test("a stalled last Git read is killed and both locks are released", (t) => {
  const fx = fixture(t);
  fx.reset([]);
  const writer = fx.ledger + ".write.lock.sqlite";
  writeFileSync(
    join(fx.bin, "git"),
    `#!/bin/sh
case "$*" in
  *'refs/remotes/origin/main^{commit}')
    if test -e '${writer}'; then
      exec python3 -c 'import signal,sqlite3,os,sys
try:
    db=sqlite3.connect(sys.argv[1],timeout=0)
    db.execute("BEGIN EXCLUSIVE")
except sqlite3.Error:
    open(sys.argv[2],"w").write(str(os.getpid()))
    signal.pause()
os.environ["PATH"]=os.environ["PATH"].split(":",1)[1]
os.execvp("git",["git"]+sys.argv[3:])' '${writer}' '${fx.done}' "$@"
    fi;;
esac
PATH="\${PATH#*:}" exec git "$@"
`,
    { mode: 0o755 },
  );
  const result = fx.native();
  assert.ok(result.status === "handled" && result.exitCode === 3, JSON.stringify(result));
  assert.match(result.stdout, pythonRegex("changed before writing.*retry with"));
  assert.equal(fx.receiptText(), STALE);
  const pid = Number(readFileSync(fx.done, "utf8"));
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  for (const path of [fx.lock, writer]) {
    const lock = tryLockDb(path);
    assert.ok(lock);
    lock.release();
  }
});

void test("a different tip before staging cannot become the approved local tip", (t) => {
  const fx = fixture(t);
  fx.reset([]);
  const ref = "refs/remotes/origin/main";
  const { head } = fx.rows.implementation as { head: string };
  const { openSync } = fs;
  let moved = false;
  const staged = t.mock.method(fs, "openSync", (...args: Parameters<typeof openSync>) => {
    if (!moved && String(args[0]).startsWith(join(fx.work, ".orch-")) && args[1] === "wx") {
      const update = spawnSync("git", ["update-ref", ref, head], { cwd: fx.repo, env: fx.env });
      assert.equal(update.status, 0);
      moved = true;
    }
    return openSync(...args);
  });
  syncBuiltinESMExports();
  try {
    const result = fx.native();
    assert.ok(moved);
    assert.ok(result.status === "handled" && result.exitCode === 3, JSON.stringify(result));
    assert.equal(fx.receiptText(), STALE);
  } finally {
    staged.mock.restore();
    syncBuiltinESMExports();
  }
});

for (const external of [false, true])
  void test(`a Python finding between staging and the publication lock withdraws the plan approval (external=${external})`, (t) => {
    const fx = fixture(t, "plan-x", external);
    fx.reset([]);
    fx.onSecondRead(`touch '${fx.done}'`);
    const { base, head } = fx.rows.implementation as Record<"base" | "head", string>;
    const { openSync } = fs;
    let strict = "";
    const opened = t.mock.method(fs, "openSync", (...args: Parameters<typeof openSync>) => {
      if (args[0] === fx.lock && strict === "" && existsSync(fx.done)) {
        assert.ok(fs.readdirSync(fx.work).some((name) => name.startsWith(".orch-")));
        assert.equal(fx.receiptText(), STALE);
        const writer = spawnSync(
          "python3",
          [
            join(SCRIPTS, "orch.py"),
            "review-round",
            "--ref",
            "plan-x",
            "--ledger",
            fx.ledger,
            "--assets",
            fx.assets,
            "--run-id",
            "late-block",
            "--result",
            "findings",
            "--finding-class",
            "regression-vs-base",
            "--evidence",
            "late",
            "--repo-name",
            "demo",
            "--repo-dir",
            fx.repo,
            "--base",
            base,
            "--head",
            head,
          ],
          {
            cwd: fx.repo,
            env: { ...fx.env, AO_ENGINE: "python" },
            encoding: "utf8",
            timeout: PROCESS_HANG_TIMEOUT_MS,
          },
        );
        assert.equal(writer.status, 0, writer.stdout + writer.stderr);
        strict = readFileSync(fx.ledger, "utf8");
      }
      return openSync(...args);
    });
    syncBuiltinESMExports();
    try {
      const result = fx.native();
      assert.ok(strict.includes("late-block"));
      assert.equal(fx.receiptText(), STALE);
      assert.ok(!fs.readdirSync(fx.work).some((name) => name.startsWith(".orch-")));
      assert.ok(result.status === "handled" && result.exitCode === 3, JSON.stringify(result));
      assert.ok(result.stdout.includes("review findings: late-block"), result.stdout);
      fx.reset([]);
      writeFileSync(fx.ledger, strict);
      assert.deepEqual(result, { status: "handled", ...fx.python() });
      assert.equal(fx.receiptText(), STALE);
    } finally {
      opened.mock.restore();
      syncBuiltinESMExports();
    }
  });
