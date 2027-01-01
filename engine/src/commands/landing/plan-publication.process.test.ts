import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  renameSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";

import { pythonRegex } from "../../parity/regex.ts";
import { tryLockDb } from "../shared/lock-db.ts";
import { runWithoutPython } from "../shared/standalone.ts";
import { landCheckCmd } from "./entry-p9b.ts";
import {
  cleanRow,
  github,
  makeAdapter,
  makeRepoFixture,
  runPy,
} from "./node-compositor-fixture.test.ts";

const SCRIPTS = resolve(import.meta.dirname, "../../../../skills/agent-orchestration/scripts");
const target = "github.com/org/demo#7";
const STALE = "existing";
const RUN_FIELDS = pythonRegex(String.raw`"(ts|idempotency_key)":"[^"]*"`, "g");

type Row = Readonly<Record<string, unknown>>;

function fixture(t: TestContext, label = "plan-x", external = false) {
  const fx = makeRepoFixture("## Orchestration\n- Repo-name: demo\n- Land: squash merge\n");
  const { dir, repo, assets, base, head } = fx;
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const [bin, work, calls] = [join(dir, "bin"), join(dir, "work"), join(dir, "calls")];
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
  const live = { repo: "github.com/org/demo", target, base, head, base_ref: "main" };
  const adapter = external
    ? makeAdapter(
        join(dir, "adapter"),
        `open(${JSON.stringify(calls)}, "a").write("live\\n")\nprint(${JSON.stringify(JSON.stringify(live))})`,
      )
    : "github";
  args.push("--adapter", adapter, "--plan-ref", label);

  const ref_identity = { kind: "local", version: 1, namespace: "demo", local_id: label };
  const common = { repo: "demo", ref: label, ref_identity };
  const author = { event: "implementation", role: "implementer", model: "gpt-5.4" };
  const implementation = { ...common, ...author, base, head };
  const review = { ...cleanRow(label, base, head, "r"), ...common };
  const start: readonly Row[] = [implementation, review];
  const dump = (rows: readonly Row[]) => rows.map((row) => JSON.stringify(row) + "\n").join("");

  let gate: string | undefined;
  const reset = (arriving: readonly Row[], initial = start) => {
    for (const path of [work, next, done]) rmSync(path, { recursive: true, force: true });
    mkdirSync(work);
    writeFileSync(calls, "");
    writeFileSync(receipt, STALE);
    writeFileSync(lock, "", { mode: 0o600 });
    writeFileSync(ledger, dump(initial));
    if (gate !== undefined) writeFileSync(ledger + ".gates.json", gate);
    writeFileSync(next, dump(arriving));
  };
  const files = () =>
    readdirSync(work)
      .sort()
      .filter((name) => !name.includes(".sqlite"))
      .map((name) => [
        name,
        readFileSync(join(work, name), "utf8").replaceAll(RUN_FIELDS, '"$1":""'),
      ]);
  const native = (more: Partial<Parameters<typeof landCheckCmd>[1]> = {}) =>
    (external ? runWithoutPython : <T>(run: () => T) => run())(() =>
      landCheckCmd(["land-check", ...args], {
        cwd: repo,
        boundAdmission: more.boundAdmission ?? label === "plan_x",
        env: { ...env, ...more.env },
        ...(more.private ? { private: more.private } : {}),
      }),
    );
  const python = (more: Record<string, string> = {}) => runPy(args, repo, { ...env, ...more });
  const seedGate = () => {
    reset([], [...start, { ...common, event: "review-cap", decision: "ask" }]);
    assert.equal(python().exitCode, 3);
    gate = readFileSync(ledger + ".gates.json", "utf8");
  };
  const receiptText = () => readFileSync(receipt, "utf8");
  const forgeCalls = () => readFileSync(calls, "utf8");
  const paths = { assets, bin, done, ledger, lock, next, repo };
  const rows = { common, implementation, review, start };
  return {
    ...paths,
    receipt,
    args,
    env,
    files,
    forgeCalls,
    native,
    python,
    receiptText,
    reset,
    rows,
    seedGate,
  };
}

type Fixture = ReturnType<typeof fixture>;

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

const AT_LOCK = [
  ["nothing new", ({ start }) => start, 0, true],
  [
    "a replaced implementation",
    ({ implementation, review }) => [{ ...implementation, model: "other" }, review],
    0,
    true,
  ],
  ["a blocking cap", (rows) => [...rows.start, ...cap(rows)], 3, true],
  ["a disqualifying author", (rows) => [...rows.start, ...author(rows)], 3, false],
  [
    "an older dirty round",
    ({ review, start }) => [{ ...review, run_id: "old", dirty: true }, ...start],
    0,
    false,
  ],
  [
    "a later unbound round",
    ({ review, start }) => [...start, { ...review, run_id: "old", base: null }],
    3,
    false,
  ],
  ["an unverified report", ({ start }) => [...start, report()], 0, false],
  ["the removal of the plan", () => [], 3, false],
] as const satisfies readonly (readonly [string, Arriving, number, boolean])[];

for (const label of ["plan-x", "plan_x"])
  for (const gated of [false, true])
    for (const [name, arriving, code] of AT_LOCK) {
      const start = gated ? "a recorded hold" : "no gate";
      void test(`${label} from ${start} decides on ${name}`, (t) => {
        const fx = fixture(t, label);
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
        assert.deepEqual(direct, { status: "handled", ...oracle });
        assert.deepEqual({ calls: fx.forgeCalls(), files: fx.files() }, expected);
      });
    }

for (const [name, arriving, code, exact] of AT_LOCK)
  void test(`a standalone external adapter at the lock: ${name}`, (t) => {
    const fx = fixture(t, "plan-x", true);
    const rows = arriving(fx.rows);
    fx.reset(rows);
    const oracle = pythonAtLock(fx);
    const expected = { calls: fx.forgeCalls().repeat(code === 0 ? 2 : 1), files: fx.files() };
    fx.reset(rows);
    const direct = nativeAtLock(t, fx);
    assert.ok(existsSync(fx.done), "the rows did not reach the engine at the lock");
    if (exact) {
      assert.deepEqual(direct, { status: "handled", ...oracle });
      assert.deepEqual({ calls: fx.forgeCalls(), files: fx.files() }, expected);
    } else {
      assert.ok(direct.status === "handled" && direct.exitCode === 3, JSON.stringify(direct));
      assert.equal(fx.receiptText(), STALE);
    }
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

void test("the wider initial projection stays outside production admission", (t) => {
  const fx = fixture(t, "plan_x");
  fx.reset([]);
  rmSync(fx.lock);
  const before = fx.files();
  assert.deepEqual(fx.native({ boundAdmission: false }), {
    status: "defer",
    reason: "plan transfer requires bound reviews",
  });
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

function changeBeforeReceipt(fx: Fixture, change: "append" | "replace" | "churn" | "round") {
  rmSync(fx.lock, { force: true });
  const git = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
  const free = `import sqlite3, sys
db = sqlite3.connect(sys.argv[1], timeout=0)
db.execute("BEGIN EXCLUSIVE")
db.rollback()`;
  const { base, head } = fx.rows.implementation;
  const write = {
    round: `mv '${fx.next}' '${fx.done}' && AO_ENGINE=python python3 '${SCRIPTS}/orch.py' review-round \
      --ref plan-x --run-id r2 --result findings --finding-class regression-vs-base --evidence late \
      --repo-name demo --repo-dir '${fx.repo}' --base ${base} --head ${head} \
      --ledger '${fx.ledger}' --assets '${fx.assets}' > '${fx.done}' 2>&1
      cp '${fx.ledger}' '${fx.done}.ledger'
      cp '${fx.ledger}.gates.json' '${fx.done}.gates'
      cp '${fx.ledger}.selection-cache.json' '${fx.done}.cache'`,
    append: `cat '${fx.next}' >> '${fx.ledger}' && mv '${fx.next}' '${fx.done}'`,
    replace: `cp '${fx.next}' '${fx.ledger}.new' && mv '${fx.ledger}.new' '${fx.ledger}' && mv '${fx.next}' '${fx.done}'`,
    churn: `cat '${fx.next}' >> '${fx.ledger}' && echo x >> '${fx.done}'`,
  }[change];
  writeFileSync(
    join(fx.bin, "git"),
    `#!/bin/sh
case "$*" in
*ls-tree*".agents AGENTS.md"*)
  if [ -e '${fx.lock}' ] && [ -e '${fx.next}' ] && python3 -c '${free}' '${fx.lock}' 2>/dev/null; then
    ${write}
  fi;;
esac
exec '${git}' "$@"
`,
    { mode: 0o755 },
  );
}

for (const label of ["plan-x", "plan_x"])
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
  ] as const satisfies readonly (readonly [
    string,
    Arriving,
    "append" | "replace",
    number,
    string,
  ])[]) {
    void test(`${label} decides again after the approval: ${name}`, (t) => {
      const fx = fixture(t, label);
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
      assert.equal(fx.receiptText() === STALE, code === 3);
      const first = { calls: fx.forgeCalls(), files: fx.files() };
      assert.ok(existsSync(fx.done), "the rows did not arrive before the receipt");
      rmSync(join(fx.bin, "git"));
      fx.reset([], change === "replace" ? rows : [...fx.rows.start, ...rows]);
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

void test("a ledger that never settles holds after eight decisions", (t) => {
  const fx = fixture(t);
  fx.reset([fx.rows.review]);
  changeBeforeReceipt(fx, "churn");
  const result = fx.native();
  assert.ok(result.status === "handled" && result.exitCode === 3, JSON.stringify(result));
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

void test("a Python review-round writer invalidates production approval", (t) => {
  const fx = fixture(t);
  fx.seedGate();
  fx.reset([]);
  const old = fx.python();
  assert.equal(old.exitCode, 0);
  const issued = fx.receiptText();
  assert.notEqual(issued, STALE);

  fx.reset([]);
  changeBeforeReceipt(fx, "round");
  assert.deepEqual(fx.python(), old);
  assert.equal(fx.receiptText(), issued);
  assert.ok(readFileSync(fx.ledger, "utf8").includes("r2"), readFileSync(fx.done, "utf8"));

  fx.reset([]);
  rmSync(fx.lock);
  const cli = resolve(import.meta.dirname, "../../cli.ts");
  const result = spawnSync(process.execPath, [cli, "land-check", ...fx.args], {
    cwd: fx.repo,
    encoding: "utf8",
    timeout: 60000,
    env: { ...fx.env, AO_ENGINE: "ts", AO_ALLOW_PYTHON: "0" },
  });
  assert.equal(result.status, 3, result.stdout + result.stderr);
  assert.ok(result.stdout.includes("review findings: r2"), result.stdout);
  assert.equal(fx.receiptText(), STALE);
  const actual = fx.files();
  rmSync(join(fx.bin, "git"));
  fx.reset([]);
  copyFileSync(fx.done + ".ledger", fx.ledger);
  copyFileSync(fx.done + ".gates", fx.ledger + ".gates.json");
  copyFileSync(fx.done + ".cache", fx.ledger + ".selection-cache.json");
  const fresh = fx.python();
  assert.deepEqual(
    { exitCode: result.status, stdout: result.stdout, stderr: result.stderr },
    fresh,
  );
  assert.deepEqual(actual, fx.files());
});

for (const change of ["move", "delete"])
  void test(`the selected tracking ref can ${change} without a remote HEAD`, (t) => {
    const fx = fixture(t);
    fx.seedGate();
    fx.reset([]);
    rmSync(fx.lock);
    rmSync(join(fx.repo, ".git/refs/remotes/origin/HEAD"));
    const gh = join(fx.bin, "gh");
    const ref = "refs/remotes/origin/main";
    const update = change === "move" ? `${ref} ${fx.rows.implementation.head}` : `-d ${ref}`;
    const hook = `if [ -e '${fx.lock}' ] && [ ! -e '${fx.done}' ]; then
case "$*" in *git/ref/*)
git -C '${fx.repo}' update-ref ${update} && touch '${fx.done}'
;;esac
fi`;
    writeFileSync(gh, readFileSync(gh, "utf8").replace("#!/bin/sh", "#!/bin/sh\n" + hook));
    const result = fx.native();
    assert.ok(existsSync(fx.done));
    assert.equal(result.status, "handled");
    assert.equal(result.exitCode, 3);
    assert.equal(fx.receiptText(), STALE);
    assert.match(readFileSync(fx.ledger + ".gates.json", "utf8"), HOLD_REASON);
  });
