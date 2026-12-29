import assert from "node:assert/strict";
import fs, {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test } from "node:test";

import { pythonRegex } from "../../parity/regex.ts";
import { tryLockDb } from "../shared/lock-db.ts";
import {
  ARCHIVE,
  landCheckCmd,
  lastPolicyBlobIndex,
  makeDirectFixture,
  runPy,
  spawnUtf8Exec,
  STALE,
  type DirectFx,
} from "./direct-publication-chain.process.test.ts";

for (const mode of ["github", "external", "forge-state"] as const)
  void test(`direct lock trace (${mode}): exact Git probe under both locks immediately before one rename`, (t) => {
    const fx = makeDirectFixture(t, { mode });
    fx.reset();
    const log = join(fx.dir, "commands");
    const probe = `import sqlite3, sys, json
try:
    db = sqlite3.connect(sys.argv[1], timeout=0)
    db.execute("BEGIN EXCLUSIVE"); db.rollback(); print("free")
except sqlite3.Error:
    try:
        other = sqlite3.connect(sys.argv[2], timeout=0)
        other.execute("BEGIN EXCLUSIVE"); print("writer-only")
    except sqlite3.Error:
        print(json.dumps(sys.argv[3:]))`;
    const check = `[ ! -e '${fx.writerLock}' ] || python3 -c '${probe}' '${fx.writerLock}' '${fx.lock}' "$@" >> '${log}'`;
    writeFileSync(fx.writerLock, "", { mode: 0o600 });
    writeFileSync(join(fx.bin, "git"), `#!/bin/sh\n${check}\nPATH="\${PATH#*:}" exec git "$@"\n`, {
      mode: 0o755,
    });
    if (mode === "external") {
      const pyCheck = `if os.path.exists(${JSON.stringify(fx.writerLock)}):
    import sqlite3
    try:
        db = sqlite3.connect(${JSON.stringify(fx.writerLock)}, timeout=0)
        db.execute("BEGIN EXCLUSIVE"); db.rollback()
        open(${JSON.stringify(log)}, "a").write("adapter:free\\n")
    except sqlite3.Error:
        open(${JSON.stringify(log)}, "a").write("adapter:held\\n")\n`;
      const source = readFileSync(fx.adapterPath, "utf8");
      writeFileSync(
        fx.adapterPath,
        source.replace("req = json.load(sys.stdin)\n", `req = json.load(sys.stdin)\n${pyCheck}`),
      );
    } else if (mode === "github") {
      const gh = join(fx.bin, "gh");
      writeFileSync(gh, readFileSync(gh, "utf8").replace("#!/bin/sh\n", `#!/bin/sh\n${check}\n`));
    }
    const held = (path: string): boolean => {
      const lock = tryLockDb(path);
      lock?.release();
      return !lock;
    };
    const { renameSync: rename } = fs;
    const locks: boolean[][] = [];
    const renamed = t.mock.method(fs, "renameSync", (...a: Parameters<typeof rename>) => {
      if (a[1] === fx.receipt) {
        locks.push([held(fx.lock), held(fx.writerLock)]);
        fs.appendFileSync(log, "rename\n");
      }
      rename(...a);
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
    const trace = commands.filter((s) => s !== "free" && s !== "adapter:free");
    assert.equal(trace.length, 2, JSON.stringify(trace));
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

void test("direct path: a stalled final Git probe is killed and both locks are released", (t) => {
  const fx = makeDirectFixture(t, { mode: "github" });
  fx.reset();
  const pidFile = join(fx.dir, "stalled.pid");
  writeFileSync(
    join(fx.bin, "git"),
    `#!/bin/sh
case "$*" in
  *'refs/remotes/origin/main^{commit}')
    if test -e '${fx.writerLock}'; then
      exec python3 -c 'import signal,sqlite3,os,sys
try:
    db=sqlite3.connect(sys.argv[1],timeout=0)
    db.execute("BEGIN EXCLUSIVE")
except sqlite3.Error:
    open(sys.argv[2],"w").write(str(os.getpid()))
    signal.pause()
os.environ["PATH"]=os.environ["PATH"].split(":",1)[1]
os.execvp("git",["git"]+sys.argv[3:])' '${fx.writerLock}' '${pidFile}' "$@"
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
  const pid = Number(readFileSync(pidFile, "utf8"));
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  for (const path of [fx.lock, fx.writerLock]) {
    const lock = tryLockDb(path);
    assert.ok(lock);
    lock.release();
  }
});

void test("direct path: concurrent blocking review-round and review-cap during publication hold", async (t) => {
  for (const [name, write, expected] of [
    [
      "review-round findings",
      (fx: DirectFx) => fx.lateFinding("late-pub"),
      "review findings: late-pub",
    ],
    ["review-cap ask", (fx: DirectFx) => fx.lateCapAsk(), "review-round --cap"],
  ] as const)
    await t.test(name, () => {
      const fx = makeDirectFixture(t, { mode: "github" });
      fx.reset();
      let fired = false;
      const { openSync } = fs;
      const staged = t.mock.method(fs, "openSync", (...a: Parameters<typeof openSync>) => {
        if (!fired && String(a[0]).startsWith(join(fx.out, ".orch-")) && a[1] === "wx") {
          fired = true;
          write(fx);
        }
        return openSync(...a);
      });
      syncBuiltinESMExports();
      try {
        const result = fx.native();
        assert.ok(fired);
        assert.ok(result.status === "handled" && result.exitCode === 3, JSON.stringify(result));
        assert.ok(result.stdout.includes(expected), result.stdout);
        assert.equal(fx.receiptText(), STALE);
        assert.deepEqual(readdirSync(fx.out), ["receipt"]);
      } finally {
        staged.mock.restore();
        syncBuiltinESMExports();
      }
    });
});

void test("direct path: late Python review-round finding before effect validation holds (locked.log repro)", (t) => {
  const fx = makeDirectFixture(t, { mode: "forge-state" });
  fx.reset();
  const at = lastPolicyBlobIndex((exec) => void fx.native({ exec }));
  fx.reset();
  let [i, injected] = [0, false];
  const result = fx.native({
    exec: (req) => {
      if (i++ === at && !injected) {
        injected = true;
        fx.lateFinding("late-block");
      }
      return spawnUtf8Exec(req);
    },
  });
  assert.ok(injected);
  assert.ok(result.status === "handled" && result.exitCode === 3, JSON.stringify(result));
  assert.ok(result.stdout.includes("review findings: late-block"), result.stdout);
  assert.equal(fx.receiptText(), STALE);
  assert.deepEqual(readdirSync(fx.out), ["receipt"]);
  const strict = runPy(fx.args.slice(0, fx.args.indexOf("--write-receipt")), fx.repo, fx.env);
  assert.equal(strict.exitCode, 3);
});

void test("direct path: unrelated row and benign metadata during merged-result check publish", async (t) => {
  const cases = [
    [
      "unrelated ledger row",
      (f: DirectFx) => `echo '{"event":"log","repo":"other","ref":"other-1"}' >> '${f.ledger}'`,
    ],
    [
      "assets followups",
      (f: DirectFx) => `printf 'followups:\\n  - text: later\\n' >> '${f.assets}'`,
    ],
    [
      "assets updated",
      (f: DirectFx) =>
        `printf 'updated: 2026-12-26T00:00:00Z\\n' > '${f.assets}.n' && cat '${f.assets}' >> '${f.assets}.n' && mv '${f.assets}.n' '${f.assets}'`,
    ],
    ["assets comment", (f: DirectFx) => `echo '# benign comment' >> '${f.assets}'`],
    [
      "~/.gitconfig created",
      (f: DirectFx) => `printf '[user]\\n\\tname = Test\\n' > '${f.env["HOME"]}/.gitconfig'`,
    ],
  ] as const;
  for (const [name, scriptOf] of cases)
    await t.test(name, () => {
      const scratch = makeDirectFixture(t, { mode: "github" });
      const [calls, hook] = [join(scratch.dir, "check-calls"), join(scratch.dir, "check.sh")];
      const fx = makeDirectFixture(t, {
        mode: "github",
        advance: true,
        mergedCheck: JSON.stringify(["sh", hook]),
      });
      writeFileSync(hook, `#!/bin/sh\necho run >> '${calls}'\n${scriptOf(fx)}\n`, { mode: 0o755 });
      fx.reset();
      const oracle = fx.python();
      assert.equal(oracle.exitCode, 0, oracle.stdout + oracle.stderr);
      assert.notEqual(fx.receiptText(), STALE);
      rmSync(calls, { force: true });
      rmSync(join(fx.env["HOME"] ?? "", ".gitconfig"), { force: true });
      fx.reset();
      const direct = fx.native();
      assert.ok(direct.status === "handled" && direct.exitCode === 0, JSON.stringify(direct));
      assert.notEqual(fx.receiptText(), STALE);
      assert.equal(readFileSync(calls, "utf8").trim().split("\n").length, 1);
    });
});

void test("direct path: linked refs/remotes/origin directory publishes when unchanged", (t) => {
  const fx = makeDirectFixture(t, { mode: "github" });
  fx.reset();
  const originDir = join(fx.repo, ".git", "refs", "remotes", "origin");
  const moved = join(fx.repo, ".git", "moved-origin");
  renameSync(originDir, moved);
  symlinkSync(moved, originDir);
  const direct = fx.native();
  assert.ok(direct.status === "handled" && direct.exitCode === 0, JSON.stringify(direct));
  assert.notEqual(fx.receiptText(), STALE);
});

void test("direct path: second invalidation reuses identical merged-result check and holds on late finding", (t) => {
  const scratch = makeDirectFixture(t, { mode: "forge-state" });
  const hook = join(scratch.dir, "mr-check.sh");
  const fx = makeDirectFixture(t, {
    mode: "forge-state",
    advance: true,
    mergedCheck: JSON.stringify(["sh", hook]),
  });
  const mrCalls = join(fx.dir, "mr-calls");
  writeFileSync(hook, `#!/bin/sh\necho mr >> '${mrCalls}'\n`, { mode: 0o755 });
  const onStage = (fn: (n: number) => void) => {
    let count = 0;
    const { openSync } = fs;
    const staged = t.mock.method(fs, "openSync", (...a: Parameters<typeof openSync>) => {
      if (String(a[0]).startsWith(join(fx.out, ".orch-")) && a[1] === "wx") fn(++count);
      return openSync(...a);
    });
    syncBuiltinESMExports();
    try {
      return { res: fx.native(), count };
    } finally {
      staged.mock.restore();
      syncBuiltinESMExports();
    }
  };
  fx.reset();
  const first = onStage((n) => {
    if (n <= 2) writeFileSync(fx.ledger, JSON.stringify(fx.review) + "\n", { flag: "a" });
  });
  assert.ok(first.res.status === "handled" && first.res.exitCode === 0, JSON.stringify(first.res));
  assert.equal(first.count, 3);
  assert.notEqual(fx.receiptText(), STALE);
  assert.equal(readFileSync(mrCalls, "utf8").trim().split("\n").length, 1);

  rmSync(mrCalls, { force: true });
  fx.reset();
  const second = onStage((n) => {
    if (n === 1) writeFileSync(fx.ledger, JSON.stringify(fx.review) + "\n", { flag: "a" });
    else if (n === 2) fx.lateFinding("late-second");
  });
  assert.ok(
    second.res.status === "handled" && second.res.exitCode === 3,
    JSON.stringify(second.res),
  );
  assert.ok(second.res.stdout.includes("review findings: late-second"), second.res.stdout);
  assert.equal(fx.receiptText(), STALE);
});

void test("direct path: rotation, relink, interrupted row and continuous churn", async (t) => {
  const onStage = (
    outDir: string,
    run: () => ReturnType<typeof landCheckCmd>,
    fn: (n: number) => void,
  ) => {
    let count = 0;
    const { openSync } = fs;
    const staged = t.mock.method(fs, "openSync", (...a: Parameters<typeof openSync>) => {
      if (String(a[0]).startsWith(join(outDir, ".orch-")) && a[1] === "wx") fn(++count);
      return openSync(...a);
    });
    syncBuiltinESMExports();
    try {
      return { res: run(), count };
    } finally {
      staged.mock.restore();
      syncBuiltinESMExports();
    }
  };
  await t.test("rotation before publication redecides and publishes", () => {
    const fx = makeDirectFixture(t, { mode: "forge-state" });
    fx.reset();
    const { res, count } = onStage(
      fx.out,
      () => fx.native(),
      (n) => {
        if (n === 1) {
          renameSync(fx.ledger, fx.ledger + ARCHIVE);
          writeFileSync(fx.ledger, "");
        }
      },
    );
    assert.equal(count, 2);
    assert.ok(res.status === "handled" && res.exitCode === 0, JSON.stringify(res));
    assert.notEqual(fx.receiptText(), STALE);
  });
  await t.test("ledger directory symlink retargeted before publication holds", () => {
    const fx = makeDirectFixture(t, { mode: "forge-state" });
    fx.reset();
    const [linkDir, otherDir] = [join(fx.dir, "linked-work"), join(fx.dir, "other-work")];
    symlinkSync(fx.work, linkDir);
    mkdirSync(otherDir);
    writeFileSync(join(otherDir, "ledger.jsonl"), readFileSync(fx.ledger));
    const linkedArgs = fx.args.map((arg) =>
      arg === fx.ledger ? join(linkDir, "ledger.jsonl") : arg,
    );
    const { res, count } = onStage(
      fx.out,
      () => landCheckCmd(["land-check", ...linkedArgs], { cwd: fx.repo, env: fx.env }),
      (n) => {
        if (n === 1) {
          rmSync(linkDir);
          symlinkSync(otherDir, linkDir);
        }
      },
    );
    assert.equal(count, 1);
    assert.ok(res.status === "handled" && res.exitCode === 3, JSON.stringify(res));
    assert.equal(fx.receiptText(), STALE);
  });
  await t.test("interrupted row during publication holds and preserves receipt", () => {
    const fx = makeDirectFixture(t, { mode: "forge-state" });
    fx.reset();
    const { res } = onStage(
      fx.out,
      () => fx.native(),
      (n) => {
        if (n === 1) writeFileSync(fx.ledger, '{"event":"review-round"', { flag: "a" });
      },
    );
    assert.ok(res.status === "handled" && res.exitCode === 3, JSON.stringify(res));
    assert.equal(fx.receiptText(), STALE);
  });
  await t.test("continuous churn stops after 8 attempts and preserves receipt", () => {
    const fx = makeDirectFixture(t, { mode: "forge-state" });
    fx.reset();
    const { res, count } = onStage(
      fx.out,
      () => fx.native(),
      () => {
        writeFileSync(fx.ledger, JSON.stringify(fx.review) + "\n", { flag: "a" });
      },
    );
    assert.equal(count, 8);
    assert.ok(res.status === "handled" && res.exitCode === 3, JSON.stringify(res));
    assert.ok(res.stdout.includes("review ledger changed continuously"), res.stdout);
    assert.equal(fx.receiptText(), STALE);
  });
});

for (const [name, change, code] of [
  ["assets comment", (f: DirectFx) => `echo '# note' >> '${f.assets}'`, 0],
  [
    "assets followups",
    (f: DirectFx) => `printf 'followups:\\n  - text: later\\n' >> '${f.assets}'`,
    0,
  ],
  ["updated below policy", (f: DirectFx) => `echo updated: 2027-01-02 >> '${f.assets}'`, 0],
  ["integer to float", (f: DirectFx) => `sed -i 's/version: 1/version: 1.0/' '${f.assets}'`, 3],
  ["round limit", (f: DirectFx) => `sed -i 's/max_rounds: 3/max_rounds: 4/' '${f.assets}'`, 3],
  ["signed zero", (f: DirectFx) => `sed -i 's/weight: 0.0/weight: -0.0/' '${f.assets}'`, 3],
  ["AGENTS.md touch", () => "touch AGENTS.md", 0],
  ["orchestration touch", () => "touch .agents/orchestration.md", 0],
  ["forge-state touch", (f: DirectFx) => `touch '${f.forgeState}'`, 0],
  ["orchestration policy", () => "echo '- Land: manual' >> .agents/orchestration.md", 3],
  ["orchestration deletion", () => "rm .agents/orchestration.md", 3],
  ["assets policy", (f: DirectFx) => `echo 'new_policy: true' >> '${f.assets}'`, 3],
  ["checkout policy", () => "echo '- Land: manual' >> AGENTS.md", 3],
  ["forge-state edit", (f: DirectFx) => `echo ' ' >> '${f.forgeState}'`, 3],
] as const)
  void test(`direct path: ${name} during the final Git read`, (t) => {
    const fx = makeDirectFixture(t, { mode: "forge-state" });
    fx.reset();
    mkdirSync(join(fx.repo, ".agents"), { recursive: true });
    writeFileSync(join(fx.repo, ".agents/orchestration.md"), "- Land: squash merge\n");
    const policy = readFileSync(fx.assets, "utf8").replace(
      "  review:",
      "  review:\n    max_rounds: 3",
    );
    writeFileSync(fx.assets, "version: 1\nweight: 0.0\n" + policy);
    const done = join(fx.dir, "done");
    writeFileSync(
      join(fx.bin, "git"),
      `#!/bin/sh
case "$*" in
  *'refs/remotes/origin/main^{commit}')
    if test -e '${fx.writerLock}'; then
      ${change(fx)} || exit 2
      echo changed > '${done}'
    fi;;
esac
PATH="\${PATH#*:}" exec git "$@"
`,
      { mode: 0o755 },
    );
    const result = fx.native();
    assert.ok(existsSync(done));
    assert.ok(result.status === "handled" && result.exitCode === code, JSON.stringify(result));
    assert.equal(fx.receiptText() === STALE, code === 3);
  });

void test("direct path: ledger rotation with innocuous or policy changes during merged-result", async (t) => {
  const cases: readonly (readonly [string, (f: DirectFx) => string, number])[] = [
    ["~/.gitconfig created", (f) => `echo '[user]' > '${f.env["HOME"]}/.gitconfig'`, 0],
    [
      "~/.config/git/config created",
      (f) =>
        `mkdir -p '${f.env["HOME"]}/.config/git' && echo '[user]' > '${f.env["HOME"]}/.config/git/config'`,
      0,
    ],
    ["assets followups", (f) => `printf 'followups:\\n  - text: later\\n' >> '${f.assets}'`, 0],
    ["assets comment", (f) => `echo '# note' >> '${f.assets}'`, 0],
    ["assets updated", (f) => `echo 'updated: 2027-01-02' >> '${f.assets}'`, 0],
    ["forge-state touch", (f) => `touch '${f.forgeState}'`, 0],
    ["assets policy edit", (f) => `echo 'new_policy: true' >> '${f.assets}'`, 3],
    ["forge-state content edit", (f) => `echo ' ' >> '${f.forgeState}'`, 3],
  ];
  for (const [label, extra, expected] of cases)
    await t.test(label, () => {
      const scratch = makeDirectFixture(t, { mode: "forge-state" });
      const hook = join(scratch.dir, "combo-mr.sh");
      const fx = makeDirectFixture(t, {
        mode: "forge-state",
        advance: true,
        mergedCheck: JSON.stringify(["sh", hook]),
      });
      const calls = join(fx.dir, "calls-mr");
      const rotate = `mv '${fx.ledger}' '${fx.ledger}${ARCHIVE}' && printf '%s\\n' '${JSON.stringify(fx.review)}' > '${fx.ledger}'`;
      writeFileSync(hook, `#!/bin/sh\nset -e\necho mr >> '${calls}'\n${rotate}\n${extra(fx)}\n`, {
        mode: 0o755,
      });
      fx.reset();
      const res = fx.native();
      assert.ok(res.status === "handled" && res.exitCode === expected, JSON.stringify(res));
      assert.equal(fx.receiptText() === STALE, expected === 3);
      assert.equal(readFileSync(calls, "utf8").trim().split("\n").length, 1);
    });
});

void test("direct path: lock-budget exhaustion during publication holds with exit 3", async (t) => {
  for (const kind of ["reviews", "writer"] as const)
    await t.test(`${kind} lock held during publication`, () => {
      const fx = makeDirectFixture(t, { mode: "forge-state" });
      fx.reset();
      const lockFile = kind === "reviews" ? fx.lock : fx.writerLock;
      let held: ReturnType<typeof tryLockDb>;
      const { openSync } = fs;
      const staged = t.mock.method(fs, "openSync", (...a: Parameters<typeof openSync>) => {
        if (String(a[0]).startsWith(join(fx.out, ".orch-")) && a[1] === "wx" && !held) {
          writeFileSync(lockFile, "", { mode: 0o600, flag: "a" });
          held = tryLockDb(lockFile);
          assert.ok(held, `failed to acquire ${lockFile}`);
        }
        return openSync(...a);
      });
      syncBuiltinESMExports();
      let res: ReturnType<DirectFx["native"]>;
      try {
        res = fx.native({ env: { AO_REVIEWS_LOCK_TIMEOUT_MS: "50" } });
      } finally {
        staged.mock.restore();
        syncBuiltinESMExports();
        held?.release();
      }
      assert.ok(res.status === "handled" && res.exitCode === 3, JSON.stringify(res));
      assert.ok(res.stdout.includes("the lock stayed busy"), res.stdout);
      assert.equal(fx.receiptText(), STALE);
    });
});
