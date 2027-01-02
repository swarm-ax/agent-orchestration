import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { NOW, plan, row } from "./item-harness.process.test.ts";
import {
  captureLockedGuard,
  snapshotOthers,
  verifyLockedGuard,
} from "./item-paths-snapshot.fixture.ts";

const ASSETS = "providers: []\n";
const PLAN = plan([row("a", "First")]);
const repoRoot = new URL("../../../../", import.meta.url).pathname;
const cliTs = join(repoRoot, "engine/src/cli.ts");

function makeBox() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "item-paths-guards-")));
  const [home, work] = [join(dir, "home"), join(dir, "work")];
  const stateDir = join(work, "state");
  for (const d of [join(stateDir, "plans"), home, join(dir, "codex"), join(dir, "claude")])
    mkdirSync(d, { recursive: true });
  const stateAssets = join(stateDir, "assets.yaml");
  writeFileSync(stateAssets, ASSETS);
  return {
    dir,
    home,
    work,
    stateAssets,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

void test("F4: pathExists ignores EIO when probing cwd/garden and updates state/plans/garden.md", () => {
  const box = makeBox();
  try {
    const planFile = join(box.work, "state", "plans", "garden.md");
    writeFileSync(planFile, PLAN);
    const probe = join(box.work, "garden");
    const hook = `import fs from "node:fs"; import { syncBuiltinESMExports } from "node:module";
const orig = fs.statSync;
fs.statSync = (p, ...r) => {
  if (String(p) === ${JSON.stringify(probe)}) throw Object.assign(new Error("EIO"), { code: "EIO" });
  return orig(p, ...r);
};
syncBuiltinESMExports();`;
    const flag = `--import=data:text/javascript,${encodeURIComponent(hook)}`;
    const res = spawnSync(
      process.execPath,
      [flag, "--experimental-strip-types", cliTs, "item", "garden", "a", "--state", "done", ...NOW],
      {
        cwd: box.work,
        env: {
          PATH: `${process.execPath.slice(0, process.execPath.lastIndexOf("/"))}:/bin`,
          HOME: box.home,
          CODEX_HOME: join(box.dir, "codex"),
          CLAUDE_CONFIG_DIR: join(box.dir, "claude"),
          AGENT_ORCHESTRATION_ASSETS: box.stateAssets,
          AO_ALLOW_PYTHON: "0",
          AO_ENGINE: "ts",
          AO_NO_DAEMON: "1",
        },
        encoding: "utf8",
      },
    );
    assert.equal(res.status, 0, `${res.stdout}${res.stderr}`);
    assert.ok(readFileSync(planFile, "utf8").includes("done"));
  } finally {
    box.cleanup();
  }
});

void test("F2 adversarial checks: files, binary, symlinks, empty dirs, FIFOs, and EACCES", () => {
  const box = makeBox();
  try {
    const orig = realpathSync(join(box.work, "state", "plans"));
    const probes: [string, Buffer, Buffer][] = [
      [join(box.home, "rival.md"), Buffer.from(PLAN), Buffer.from(`${PLAN}\nt-9`)],
      [join(box.work, "garden.lock.md"), Buffer.from(PLAN), Buffer.from(`${PLAN}\nt-9`)],
      [join(box.work, "garden.bin"), Buffer.from([0xff]), Buffer.from([0xfe])],
    ];
    for (const [p, a, b] of probes) {
      writeFileSync(p, a);
      const before = snapshotOthers(box.dir, orig);
      writeFileSync(p, b);
      assert.throws(() => assert.deepEqual(snapshotOthers(box.dir, orig), before), p);
    }
    // Symlink: create, retarget, replace with regular file containing target text, delete
    const sym = join(box.work, "sym.md");
    const beforeSymCreate = snapshotOthers(box.dir, orig);
    symlinkSync("target-a.md", sym);
    assert.throws(
      () => assert.deepEqual(snapshotOthers(box.dir, orig), beforeSymCreate),
      "sym create",
    );
    const beforeRetarget = snapshotOthers(box.dir, orig);
    unlinkSync(sym);
    symlinkSync("target-b.md", sym);
    assert.throws(
      () => assert.deepEqual(snapshotOthers(box.dir, orig), beforeRetarget),
      "sym retarget",
    );
    const beforeType = snapshotOthers(box.dir, orig);
    unlinkSync(sym);
    writeFileSync(sym, "target-b.md");
    assert.throws(() => assert.deepEqual(snapshotOthers(box.dir, orig), beforeType), "sym type");
    unlinkSync(sym);
    symlinkSync("target-b.md", sym);
    const beforeSymDelete = snapshotOthers(box.dir, orig);
    unlinkSync(sym);
    assert.throws(
      () => assert.deepEqual(snapshotOthers(box.dir, orig), beforeSymDelete),
      "sym delete",
    );
    // Empty directory: added and removed
    const emptyDir = join(box.work, "empty");
    const beforeDirAdd = snapshotOthers(box.dir, orig);
    mkdirSync(emptyDir);
    assert.throws(() => assert.deepEqual(snapshotOthers(box.dir, orig), beforeDirAdd), "dir add");
    const beforeDirRm = snapshotOthers(box.dir, orig);
    rmdirSync(emptyDir);
    assert.throws(() => assert.deepEqual(snapshotOthers(box.dir, orig), beforeDirRm), "dir rm");
    // FIFO: added and removed (Linux mkfifo)
    const fifo = join(box.work, "pipe");
    const beforeFifoAdd = snapshotOthers(box.dir, orig);
    if (spawnSync("mkfifo", [fifo]).status === 0) {
      const beforeFifoRm = snapshotOthers(box.dir, orig);
      assert.throws(() => assert.deepEqual(beforeFifoRm, beforeFifoAdd), "fifo add");
      unlinkSync(fifo);
      assert.throws(() => assert.deepEqual(snapshotOthers(box.dir, orig), beforeFifoRm), "fifo rm");
    }
    // Unreadable directory throws EACCES
    const locked = join(box.work, "locked");
    mkdirSync(locked, { recursive: true });
    writeFileSync(join(locked, "hidden.md"), PLAN);
    chmodSync(locked, 0);
    try {
      assert.throws(
        () => snapshotOthers(box.dir, orig),
        (err: NodeJS.ErrnoException) => err.code === "EACCES",
      );
    } finally {
      chmodSync(locked, 0o755);
    }
    // Unreadable file throws EACCES
    const secret = join(box.work, "secret.md");
    writeFileSync(secret, PLAN);
    chmodSync(secret, 0);
    try {
      assert.throws(
        () => snapshotOthers(box.dir, orig),
        (err: NodeJS.ErrnoException) => err.code === "EACCES",
      );
    } finally {
      chmodSync(secret, 0o644);
    }
  } finally {
    box.cleanup();
  }
});

void test("F1 locked guard catches chmod 0700 + rival, and deleting or recreating noaccess", () => {
  const box = makeBox();
  const orig = realpathSync(join(box.work, "state", "plans"));
  const locked = join(box.work, "noaccess");
  try {
    // 1. chmod 0700 + add inner/rival.md fails guard
    mkdirSync(join(locked, "inner"), { recursive: true });
    chmodSync(locked, 0);
    const g1 = captureLockedGuard(box.dir, orig, locked);
    chmodSync(locked, 0o700);
    writeFileSync(join(locked, "inner", "rival.md"), PLAN);
    assert.throws(() => verifyLockedGuard(box.dir, orig, g1), "chmod 0700 + rival");
    unlinkSync(join(locked, "inner", "rival.md"));
    chmodSync(locked, 0);
    // 2. Delete + recreate with exact same mode and content fails guard (pinned fd catches inode reuse)
    const g2 = captureLockedGuard(box.dir, orig, locked);
    chmodSync(locked, 0o700);
    rmSync(locked, { recursive: true, force: true });
    mkdirSync(join(locked, "inner"), { recursive: true });
    chmodSync(locked, 0);
    assert.throws(() => verifyLockedGuard(box.dir, orig, g2), "recreated noaccess");
    // 3. Deleting noaccess fails guard
    const g3 = captureLockedGuard(box.dir, orig, locked);
    chmodSync(locked, 0o700);
    rmSync(locked, { recursive: true, force: true });
    assert.throws(() => verifyLockedGuard(box.dir, orig, g3), "deleted noaccess");
  } finally {
    try {
      chmodSync(locked, 0o700);
    } catch {
      // ignore if deleted
    }
    box.cleanup();
  }
});
