// Round-2 review red tests for PR #2041 (G1 git query replay + surviving-mutant killers).
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { guardDefer } from "../../tooling/parity/write-guard.ts";
import { holdLockDb } from "../commands/shared/lock-db.ts";
import { runDispatchCheck } from "./entry.ts";
import {
  flags,
  lines,
  NOW,
  pause,
  receipt,
  round,
  rounds,
  sandbox,
  type Case,
  type Fields,
  type Sandbox,
} from "./verdict-harness.process.test.ts";

const handedOff = { _AO_HANDED_OFF: "1" };

function makeUpstream(
  dir: string,
  env: NodeJS.ProcessEnv,
): { up: string; base: string; head: string } {
  const up = join(dir, "up");
  mkdirSync(up, { recursive: true });
  const gitEnv = { ...env, GIT_AUTHOR_DATE: NOW, GIT_COMMITTER_DATE: NOW };
  const author = ["-c", "user.name=t", "-c", "user.email=t@example.com"];
  const git = (...args: string[]) => {
    const r = spawnSync("git", ["-C", up, ...author, ...args], { env: gitEnv, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  git("init", "-q");
  writeFileSync(join(up, "a.txt"), "1\n");
  git("add", "a.txt");
  git("commit", "-qm", "c1");
  const base = git("rev-parse", "HEAD");
  writeFileSync(join(up, "b.txt"), "2\n");
  git("add", "b.txt");
  git("commit", "-qm", "c2");
  const head = git("rev-parse", "HEAD");
  return { up, base, head };
}

function foreignRounds(base: string, head: string): Fields[] {
  return [1, 2, 3].map((n) =>
    round({
      repo: "old-name",
      ref: "old-name#12",
      run_id: `old-r${n}`,
      round: n,
      base,
      head,
      result: "findings",
      ref_identity: undefined,
    }),
  );
}

await test("G1: loose-object git fetch while waiting on reviews.lock.sqlite defers and matches Python rc 3", async () => {
  const baseDir = realpathSync(mkdtempSync("/tmp/dispatch-e3-r2-g1-"));
  try {
    mkdirSync(join(baseDir, "side"));
    mkdirSync(join(baseDir, "oracle"));
    const up = makeUpstream(baseDir, process.env);
    const ledgerText = lines(receipt(), ...foreignRounds(up.base, up.head));
    const spec: Case = { name: "g1-fetch", ledger: ledgerText, env: handedOff };
    const side = sandbox(spec, join(baseDir, "side"));
    const oracle = sandbox(spec, join(baseDir, "oracle"));
    oracle.repo.git("fetch", "-q", up.up, "HEAD");
    const started = join(baseDir, "started");
    const entry = new URL("entry.ts", import.meta.url).href;
    const args = flags();
    const call = [
      args,
      {
        cwd: side.work,
        assetsPath: side.env.AGENT_ORCHESTRATION_ASSETS,
        repoRoot: side.work,
        env: side.env,
      },
    ];
    const script = `import { runDispatchCheck } from ${JSON.stringify(entry)};
import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(started)}, "");
process.stdout.write(runDispatchCheck(...${JSON.stringify(call)}).status);`;
    const ledger = join(side.home, "ledger.jsonl");
    const held = holdLockDb(`${realpathSync.native(ledger)}.reviews.lock.sqlite`);
    let output = "";
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], { env: side.env });
    child.stdout.on("data", (c: Buffer) => {
      output += c.toString("utf8");
    });
    const closed = new Promise<void>((r) => child.on("close", () => r()));
    for (let i = 0; !existsSync(started) && i < 600; i++) pause(50);
    pause(400);
    side.repo.git("fetch", "-q", up.up, "HEAD");
    const packs = readdirSync(join(side.work, ".git/objects/pack"));
    assert.equal(packs.length, 0, "fetch must write only loose objects, no packfile");
    held.release();
    await closed;
    assert.equal(
      output,
      "defer",
      "loose-object fetch during lock wait must trigger rebuild and defer",
    );
    assert.equal(readFileSync(ledger, "utf8"), ledgerText, "must not append select row on defer");
    const pySide = side.python(args);
    const pyOracle = oracle.python(args);
    assert.equal(pyOracle.status, 3, `expected Python hold review (rc 3): ${pyOracle.stdout}`);
    assert.deepEqual(
      [pySide.status, pySide.stdout.replaceAll(side.home, "<HOME>")],
      [pyOracle.status, pyOracle.stdout.replaceAll(oracle.home, "<HOME>")],
    );
  } finally {
    rmSync(baseDir, { recursive: true, force: true });
  }
});

await test("G1: ref moved during wait changing log --all declared Repo-name is caught under lock", () => {
  const baseDir = realpathSync(mkdtempSync("/tmp/dispatch-e3-r2-log-"));
  try {
    mkdirSync(join(baseDir, "fast"));
    mkdirSync(join(baseDir, "fresh"));
    const foreign = [1, 2, 3].map((n) =>
      round({
        repo: "old-name",
        ref: "old-name#12",
        run_id: `old-r${n}`,
        round: n,
        result: "findings",
        ref_identity: undefined,
      }),
    );
    const spec: Case = {
      name: "g1-log-all",
      ledger: lines(receipt(), ...foreign),
      env: handedOff,
      prepare: (repo) => repo.commit("seed.txt", "1"),
    };
    const fastBox = sandbox(spec, join(baseDir, "fast"));
    const freshBox = sandbox(spec, join(baseDir, "fresh"));
    const addHistRef = (box: Sandbox) => {
      const parent = box.repo.git("rev-parse", "HEAD");
      const blob = spawnSync("git", ["-C", box.work, "hash-object", "-w", "--stdin"], {
        input: "## Orchestration\n\n- Repo-name: old-name\n",
        encoding: "utf8",
        env: box.env,
      }).stdout.trim();
      const tree = spawnSync("git", ["-C", box.work, "mktree"], {
        input: `100644 blob ${blob}\tAGENTS.md\n`,
        encoding: "utf8",
        env: box.env,
      }).stdout.trim();
      const commit = box.repo.git("commit-tree", tree, "-p", parent, "-m", "old");
      box.repo.git("update-ref", "refs/heads/hist", commit);
    };
    addHistRef(freshBox);
    const st = { injected: false, reloads: 0 };
    const args = flags();
    const fast = guardDefer(["dispatch-check", ...args], () =>
      runDispatchCheck(
        args,
        {
          cwd: fastBox.cwd,
          assetsPath: fastBox.env.AGENT_ORCHESTRATION_ASSETS,
          repoRoot: fastBox.work,
          env: fastBox.env,
        },
        {
          insideLock: () => {
            if (st.injected) return;
            st.injected = true;
            addHistRef(fastBox);
          },
          onReload: () => {
            st.reloads++;
          },
        },
      ),
    );
    const fresh = runDispatchCheck(args, {
      cwd: freshBox.cwd,
      assetsPath: freshBox.env.AGENT_ORCHESTRATION_ASSETS,
      repoRoot: freshBox.work,
      env: freshBox.env,
    });
    assert.equal(st.injected, true);
    assert.ok(st.reloads >= 1, "log --all change must trigger reload");
    assert.equal(fast.status, "defer");
    assert.equal(fresh.status, "defer");
    const [pyFast, pyFresh] = [fastBox.python(args), freshBox.python(args)];
    assert.deepEqual([pyFast.status, pyFast.stdout], [pyFresh.status, pyFresh.stdout]);
  } finally {
    rmSync(baseDir, { recursive: true, force: true });
  }
});

await test("G1: common call spawns zero git processes while reviews.lock.sqlite is held", () => {
  const baseDir = realpathSync(mkdtempSync("/tmp/dispatch-e3-r2-nogit-"));
  try {
    const box = sandbox(
      { name: "common-nogit", ledger: lines(receipt()), env: handedOff },
      baseDir,
    );
    const hook = join(baseDir, "count-git.mjs");
    writeFileSync(
      hook,
      `import cp from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { DatabaseSync } from "node:sqlite";
globalThis.__inLock = false;
globalThis.__gitInLock = 0;
const origExec = DatabaseSync.prototype.exec;
const origClose = DatabaseSync.prototype.close;
const origSpawn = cp.spawnSync;
DatabaseSync.prototype.exec = function (...a) {
  if (String(a[0]).includes("BEGIN IMMEDIATE")) globalThis.__inLock = true;
  return origExec.apply(this, a);
};
DatabaseSync.prototype.close = function () {
  globalThis.__inLock = false;
  return origClose.call(this);
};
cp.spawnSync = function (cmd, ...rest) {
  if (globalThis.__inLock && String(cmd) === "git") globalThis.__gitInLock++;
  return origSpawn.call(cp, cmd, ...rest);
};
syncBuiltinESMExports();
`,
    );
    const entry = new URL("entry.ts", import.meta.url).href;
    const call = [
      flags(),
      {
        cwd: box.cwd,
        assetsPath: box.env.AGENT_ORCHESTRATION_ASSETS,
        repoRoot: box.work,
        env: box.env,
      },
    ];
    const run = spawnSync(
      process.execPath,
      [
        "--import",
        hook,
        "--input-type=module",
        "-e",
        `import { runDispatchCheck } from ${JSON.stringify(entry)};
const res = runDispatchCheck(...${JSON.stringify(call)});
process.stdout.write(JSON.stringify({ status: res.status, exitCode: res.exitCode, gitInLock: globalThis.__gitInLock }));`,
      ],
      { env: box.env, encoding: "utf8" },
    );
    assert.equal(run.status, 0, run.stderr);
    const parsed = JSON.parse(run.stdout) as {
      status: string;
      exitCode: number;
      gitInLock: number;
    };
    assert.equal(parsed.status, "handled");
    assert.equal(parsed.exitCode, 0);
    assert.equal(parsed.gitInLock, 0, "common call must spawn zero git processes under the lock");
  } finally {
    rmSync(baseDir, { recursive: true, force: true });
  }
});

await test("G1: foreign-row call with >128 loose refs stays native instead of deferring", () => {
  const baseDir = realpathSync(mkdtempSync("/tmp/dispatch-e3-r2-128-"));
  try {
    const foreign = round({
      repo: "other-proj",
      ref: "other-proj#12",
      run_id: "oth-1",
      round: 1,
      base: "a".repeat(40),
      head: "b".repeat(40),
      ref_identity: undefined,
    });
    const spec: Case = {
      name: "foreign-128",
      ledger: lines(receipt(), foreign),
      env: handedOff,
      prepare: (repo) => {
        repo.commit("seed.txt", "1");
        const head = repo.git("rev-parse", "HEAD");
        const refsDir = join(repo.work, ".git/refs/heads/bulk");
        mkdirSync(refsDir, { recursive: true });
        for (let i = 0; i < 135; i++) writeFileSync(join(refsDir, `r${i}`), `${head}\n`);
      },
    };
    mkdirSync(join(baseDir, "ts"));
    mkdirSync(join(baseDir, "py"));
    const tsBox = sandbox(spec, join(baseDir, "ts"));
    const pyBox = sandbox(spec, join(baseDir, "py"));
    const args = flags();
    const res = runDispatchCheck(args, {
      cwd: tsBox.cwd,
      assetsPath: tsBox.env.AGENT_ORCHESTRATION_ASSETS,
      repoRoot: tsBox.work,
      env: tsBox.env,
    });
    assert.equal(
      res.status,
      "handled",
      `must stay native with >128 loose refs: ${JSON.stringify(res)}`,
    );
    assert.equal(res.exitCode, 0);
    const py = pyBox.python(args);
    assert.equal(py.status, 0);
    assert.equal(res.stdout, py.stdout);
  } finally {
    rmSync(baseDir, { recursive: true, force: true });
  }
});

await test("G1 & mutants: .usage.jsonl side file, .agents/orchestration.md edit, NaN+{oops, round run_id resolves, PYTHONINTMAXSTRDIGITS", () => {
  const runMutant = (
    spec: Case,
    mutate: (b: Sandbox) => void,
    expectStatus: "handled" | "defer",
  ) => {
    const baseDir = realpathSync(mkdtempSync("/tmp/dispatch-e3-r2-mut-"));
    try {
      mkdirSync(join(baseDir, "fast"));
      mkdirSync(join(baseDir, "fresh"));
      const fastBox = sandbox(spec, join(baseDir, "fast"));
      const freshBox = sandbox(spec, join(baseDir, "fresh"));
      mutate(freshBox);
      const st = { injected: false, reloads: 0 };
      const args = flags();
      const fast = guardDefer(["dispatch-check", ...args], () =>
        runDispatchCheck(
          args,
          {
            cwd: fastBox.cwd,
            assetsPath: fastBox.env.AGENT_ORCHESTRATION_ASSETS,
            repoRoot: fastBox.work,
            env: fastBox.env,
          },
          {
            insideLock: () => {
              if (st.injected) return;
              st.injected = true;
              mutate(fastBox);
            },
            onReload: () => {
              st.reloads++;
            },
          },
        ),
      );
      const fresh = runDispatchCheck(args, {
        cwd: freshBox.cwd,
        assetsPath: freshBox.env.AGENT_ORCHESTRATION_ASSETS,
        repoRoot: freshBox.work,
        env: freshBox.env,
      });
      assert.equal(st.injected, true);
      assert.ok(st.reloads >= 1, `${spec.name} must trigger reload`);
      assert.equal(fast.status, expectStatus);
      assert.equal(fresh.status, expectStatus);
    } finally {
      rmSync(baseDir, { recursive: true, force: true });
    }
  };
  // 1. .usage.jsonl side file under lock defers
  runMutant(
    { name: "usage-jsonl", ledger: lines(receipt()), env: handedOff },
    (b) => writeFileSync(join(b.home, "ledger.jsonl.usage.jsonl"), ""),
    "defer",
  );
  // 2. .agents/orchestration.md policy edit under lock catches lowered max_rounds
  runMutant(
    { name: "orch-md", ledger: lines(receipt(), ...rounds(2)), env: handedOff },
    (b) => {
      mkdirSync(join(b.work, ".agents"), { recursive: true });
      writeFileSync(
        join(b.work, ".agents/orchestration.md"),
        '## Orchestration\n\n- Repo-name: r\n- Review-options: {"max_rounds":2}\n',
      );
    },
    "defer",
  );
  // 3. resolves referencing an existing review-round's run_id ("run-00") triggers reload
  runMutant(
    { name: "round-run-id", ledger: lines(receipt(), ...rounds(2)), env: handedOff },
    (b) =>
      appendFileSync(
        join(b.home, "ledger.jsonl"),
        lines({
          event: "review-round",
          repo: "other-r",
          ref: "github.com/o/other-r#99",
          run_id: "r-other",
          resolves: ["run-00"],
          ts: NOW,
        }),
      ),
    "handled",
  );
  // 4. NaN row followed by {oops in active ledger must still defer (not downgrade malformed 2 -> 1)
  const nanDir = realpathSync(mkdtempSync("/tmp/dispatch-e3-r2-nan-"));
  try {
    const nanRow = JSON.stringify(receipt()).replace(
      '"quota_reason_mask":0',
      '"quota_reason_mask":NaN',
    );
    const box = sandbox(
      { name: "nan-then-oops", ledger: `${nanRow}\n{oops\n`, env: handedOff },
      nanDir,
    );
    const res = runDispatchCheck(flags(), {
      cwd: box.cwd,
      assetsPath: box.env.AGENT_ORCHESTRATION_ASSETS,
      repoRoot: box.work,
      env: box.env,
    });
    assert.equal(res.status, "defer", "NaN followed by {oops must still defer, not rc 1");
    assert.equal(box.python(flags()).status, 3);
  } finally {
    rmSync(nanDir, { recursive: true, force: true });
  }
  // 5. PYTHONINTMAXSTRDIGITS bypasses archive cache persistence
  const cacheDir = realpathSync(mkdtempSync("/tmp/dispatch-e3-r2-intmax-"));
  try {
    const xdgCache = join(cacheDir, "xdg-cache");
    const box = sandbox(
      {
        name: "intmax",
        files: {
          "ledger.jsonl.archive-0000000000000001": lines(
            round({
              repo: "other",
              ref: "github.com/o/other#99",
              run_id: "x",
              ref_identity: undefined,
            }),
          ),
          "ledger.jsonl": lines(receipt()),
        },
        env: { ...handedOff, XDG_CACHE_HOME: xdgCache, PYTHONINTMAXSTRDIGITS: "5000" },
      },
      cacheDir,
    );
    const res = runDispatchCheck(flags(), {
      cwd: box.cwd,
      assetsPath: box.env.AGENT_ORCHESTRATION_ASSETS,
      repoRoot: box.work,
      env: box.env,
    });
    assert.equal(res.status, "handled");
    assert.equal(
      existsSync(xdgCache),
      false,
      "PYTHONINTMAXSTRDIGITS must not persist archive cache",
    );
  } finally {
    rmSync(cacheDir, { recursive: true, force: true });
  }
});
