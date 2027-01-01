import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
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
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";

import { spawnUtf8Exec, type Exec } from "../../core/entry.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { tryLockDb } from "../shared/lock-db.ts";
import { parseLandCheck } from "../shared/namespace.ts";
import { runWithoutPython } from "../shared/standalone.ts";
import * as p8 from "./entry-p8.ts";
import { landCheckCmd, nodeCompositorPorts } from "./entry-p9b.ts";
import {
  cleanRow,
  git,
  github,
  makeAdapter,
  makeRepoFixture,
  runPy,
} from "./node-compositor-fixture.test.ts";

const SCRIPTS = resolve(import.meta.dirname, "../../../../skills/agent-orchestration/scripts");
const TARGET = "github.com/org/demo#7";
const STALE = "existing";
const ARCHIVE = ".archive-0000000000000001";
type Row = Readonly<Record<string, unknown>>;

function makeDirectFixture(
  t: TestContext,
  opts: {
    mode?: "github" | "external" | "forge-state";
    mergedCheck?: string;
    advance?: boolean;
  } = {},
) {
  const mode = opts.mode ?? "github";
  const checkLine =
    opts.mergedCheck === undefined ? "" : `- Merged-result check: ${opts.mergedCheck}\n`;
  const fx = makeRepoFixture(
    `## Orchestration\n- Repo-name: demo\n- Land: squash merge\n${checkLine}`,
  );
  const { dir, repo, assets, base, head } = fx;
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let tip = base;
  if (opts.advance) {
    tip = git(repo, ["commit-tree", `${base}^{tree}`, "-p", base, "-m", "up"]);
    git(repo, ["update-ref", "refs/remotes/origin/main", tip]);
  }
  const [bin, work, out] = [join(dir, "bin"), join(dir, "work"), join(dir, "out")];
  for (const each of [bin, work, out]) mkdirSync(each);
  writeFileSync(assets, "  landing:\n    merge_queue: off\n", { flag: "a" });
  const calls = join(dir, "calls");
  const env = {
    ...github({ ...fx, base: tip, bin, calls }, false, true),
    AO_NO_DAEMON: "1",
    LANG: "C.UTF-8",
  };
  const [ledger, receipt] = [join(work, "ledger.jsonl"), join(out, "receipt")];
  const [lock, writerLock] = [ledger + ".reviews.lock.sqlite", ledger + ".write.lock.sqlite"];
  const forgeState = join(dir, "forge-state.json");
  const live = {
    repo: "github.com/org/demo",
    target: TARGET,
    base: tip,
    head,
    base_ref: "main",
    draft: false,
    merge_queue: false,
  };
  writeFileSync(forgeState, JSON.stringify(live));
  const adapterPath =
    mode === "external"
      ? makeAdapter(
          join(dir, "adapter"),
          `open(${JSON.stringify(calls)}, "a").write("adapter\\n")\nprint(open(${JSON.stringify(forgeState)}).read())`,
        )
      : "github";
  const args = [
    "--ref",
    TARGET,
    "--target",
    TARGET,
    "--repo",
    repo,
    "--repo-name",
    "demo",
    "--risk",
    "low",
    "--base",
    base,
    "--head",
    head,
    "--ledger",
    ledger,
    "--assets",
    assets,
    "--write-receipt",
    receipt,
    ...(mode === "forge-state" ? ["--forge-state", forgeState] : ["--adapter", adapterPath]),
  ];
  const review = cleanRow(TARGET, base, head, "r1");
  const reset = (rows: readonly Row[] = [review]) => {
    for (const path of [work, out]) {
      rmSync(path, { recursive: true, force: true });
      mkdirSync(path);
    }
    writeFileSync(calls, "");
    writeFileSync(receipt, STALE);
    writeFileSync(ledger, rows.map((row) => JSON.stringify(row) + "\n").join(""));
  };
  const native = (more: Partial<Parameters<typeof landCheckCmd>[1]> = {}) =>
    (mode === "external" ? runWithoutPython : <T>(run: () => T) => run())(() =>
      landCheckCmd(["land-check", ...args], {
        cwd: repo,
        env: { ...env, ...more.env },
        ...(more.exec ? { exec: more.exec } : {}),
      }),
    );
  const python = (more: Record<string, string> = {}) => runPy(args, repo, { ...env, ...more });
  const receiptText = () => readFileSync(receipt, "utf8");
  const lateFinding = (runId = "late-block") => {
    const res = spawnSync(
      "python3",
      [
        join(SCRIPTS, "orch.py"),
        "review-round",
        "--ref",
        TARGET,
        "--ledger",
        ledger,
        "--assets",
        assets,
        "--run-id",
        runId,
        "--result",
        "findings",
        "--finding-class",
        "false-pass=1",
        "--evidence",
        "late",
        "--repo-name",
        "demo",
        "--repo-dir",
        repo,
        "--base",
        base,
        "--head",
        head,
      ],
      { cwd: repo, env: { ...env, AO_ENGINE: "python" }, encoding: "utf8", timeout: 40_000 },
    );
    assert.equal(res.status, 0, res.stdout + res.stderr);
  };
  return {
    ...fx,
    adapterPath,
    args,
    bin,
    calls,
    env,
    forgeState,
    lateFinding,
    ledger,
    lock,
    native,
    out,
    python,
    receipt,
    receiptText,
    reset,
    review,
    work,
    writerLock,
  };
}
type DirectFx = ReturnType<typeof makeDirectFixture>;

function lastPolicyBlobIndex(run: (exec: Exec) => void): number {
  const calls: string[] = [];
  run((req) => {
    calls.push(req.args.join(" "));
    return spawnUtf8Exec(req);
  });
  const at = calls.findLastIndex(
    (c) => c.includes("ls-tree") && c.endsWith("-- .agents AGENTS.md"),
  );
  assert.ok(at >= 0, `no policy blob ls-tree call in ${JSON.stringify(calls)}`);
  return at;
}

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
      if (String(a[0]).includes(".orch-") && a[1] === "wx") fn(++count);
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
    if (n <= 2)
      writeFileSync(
        fx.ledger,
        JSON.stringify(cleanRow(TARGET, fx.base, fx.head, `r-b${n}`)) + "\n",
        { flag: "a" },
      );
  });
  assert.ok(first.res.status === "handled" && first.res.exitCode === 0, JSON.stringify(first.res));
  assert.equal(first.count, 3);
  assert.notEqual(fx.receiptText(), STALE);
  assert.equal(readFileSync(mrCalls, "utf8").trim().split("\n").length, 1);

  rmSync(mrCalls, { force: true });
  fx.reset();
  const second = onStage((n) => {
    if (n === 1)
      writeFileSync(fx.ledger, JSON.stringify(cleanRow(TARGET, fx.base, fx.head, "r-b1")) + "\n", {
        flag: "a",
      });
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
  const onStage = (run: () => ReturnType<typeof landCheckCmd>, fn: (n: number) => void) => {
    let count = 0;
    const { openSync } = fs;
    const staged = t.mock.method(fs, "openSync", (...a: Parameters<typeof openSync>) => {
      if (String(a[0]).includes(".orch-") && a[1] === "wx") fn(++count);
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
      () => fx.native(),
      (n) => {
        writeFileSync(
          fx.ledger,
          JSON.stringify(cleanRow(TARGET, fx.base, fx.head, `c-${n}`)) + "\n",
          { flag: "a" },
        );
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
  ["AGENTS.md touch", () => "touch AGENTS.md", 0],
  ["assets policy", (f: DirectFx) => `echo 'new_policy: true' >> '${f.assets}'`, 3],
  ["checkout policy", () => "echo '- Land: manual' >> AGENTS.md", 3],
  ["forge-state edit", (f: DirectFx) => `echo ' ' >> '${f.forgeState}'`, 3],
] as const)
  void test(`direct path: ${name} during the final Git read`, (t) => {
    const fx = makeDirectFixture(t, { mode: "forge-state" });
    fx.reset();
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

void test("direct path with merge chain: post-append finding holds, reuse verifies current ledger, missing row re-appends", async (t) => {
  const runChain = (fx: DirectFx, exec?: Exec) => {
    const parsed = parseLandCheck(["land-check", ...fx.args], {
      cwd: fx.repo,
      home: fx.env["HOME"],
    });
    assert.equal(parsed.status, "ok");
    const lines: string[] = [];
    const env = {
      cwd: fx.repo,
      env: fx.env,
      out: (l: string) => void lines.push(l),
      ...(exec ? { exec } : {}),
    };
    const basePorts = nodeCompositorPorts(env);
    const ports: typeof basePorts = {
      ...basePorts,
      reviewEvidence: (c, cr, em) => {
        const ev = basePorts.reviewEvidence(c, cr, em);
        return typeof ev === "number" ? ev : { ...ev, chain: { merges: [fx.base] } };
      },
    };
    const rc = p8.landCheckCmd({ ...parsed.namespace }, ports);
    const rows = readFileSync(fx.ledger, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Row);
    return { rc, lines, chainRows: rows.filter((r) => r["event"] === "merge-review-chain") };
  };
  const atBlob = (fx: DirectFx, inject: () => void) => {
    fx.reset();
    const at = lastPolicyBlobIndex((exec) => void runChain(fx, exec));
    fx.reset();
    let [i, fired] = [0, false];
    const out = runChain(fx, (req) => {
      if (i++ === at && !fired) {
        fired = true;
        inject();
      }
      return spawnUtf8Exec(req);
    });
    assert.ok(fired);
    return out;
  };
  await t.test("stable merge chain appends once and publishes", () => {
    const fx = makeDirectFixture(t, { mode: "forge-state" });
    fx.reset();
    const { rc, chainRows } = runChain(fx);
    assert.equal(rc, 0);
    assert.equal(chainRows.length, 1);
    assert.notEqual(fx.receiptText(), STALE);
  });
  await t.test(
    "late Python review-round finding after chain append holds without replacing receipt",
    () => {
      const fx = makeDirectFixture(t, { mode: "forge-state" });
      const { rc, lines, chainRows } = atBlob(fx, () => fx.lateFinding("late-chain-block"));
      assert.equal(rc, 3, lines.join("\n"));
      assert.ok(
        lines.some((l) => l.includes("review findings: late-chain-block")),
        lines.join("\n"),
      );
      assert.equal(chainRows.length, 1);
      assert.equal(fx.receiptText(), STALE);
    },
  );
  await t.test(
    "benign relevant change after chain append redecides without duplicating chain row",
    () => {
      const fx = makeDirectFixture(t, { mode: "forge-state" });
      const { rc, chainRows } = atBlob(fx, () =>
        writeFileSync(
          fx.ledger,
          JSON.stringify(cleanRow(TARGET, fx.base, fx.head, "r-benign")) + "\n",
          { flag: "a" },
        ),
      );
      assert.equal(rc, 0);
      assert.equal(chainRows.length, 1);
      assert.notEqual(fx.receiptText(), STALE);
    },
  );
  await t.test(
    "rewriting ledger without the previous chain row re-appends instead of skipping",
    () => {
      const fx = makeDirectFixture(t, { mode: "forge-state" });
      fx.reset();
      const initial = readFileSync(fx.ledger, "utf8");
      const { rc, chainRows } = atBlob(fx, () => {
        writeFileSync(fx.ledger + ".tmp", initial);
        renameSync(fx.ledger + ".tmp", fx.ledger);
      });
      assert.equal(rc, 0);
      assert.equal(chainRows.length, 1);
      assert.notEqual(fx.receiptText(), STALE);
    },
  );
});
