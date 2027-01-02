import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { NOW, plan, row } from "./item-harness.process.test.ts";
import { snapshotOthers } from "./item-paths-snapshot.fixture.ts";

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

void test("F2 negative checks: rival, garden.lock.md, binary byte, and symlinks fail snapshotOthers", () => {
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
    // Create symlink
    const sym = join(box.work, "sym.md");
    const beforeCreate = snapshotOthers(box.dir, orig);
    symlinkSync("target-a.md", sym);
    assert.throws(() => assert.deepEqual(snapshotOthers(box.dir, orig), beforeCreate), "create");
    // Retarget symlink
    const beforeRetarget = snapshotOthers(box.dir, orig);
    unlinkSync(sym);
    symlinkSync("target-b.md", sym);
    assert.throws(
      () => assert.deepEqual(snapshotOthers(box.dir, orig), beforeRetarget),
      "retarget",
    );
    // Regular file containing "link:target-b.md" is distinct from symlink
    const beforeType = snapshotOthers(box.dir, orig);
    unlinkSync(sym);
    writeFileSync(sym, "target-b.md");
    assert.throws(() => assert.deepEqual(snapshotOthers(box.dir, orig), beforeType), "type");
    // Delete symlink
    unlinkSync(sym);
    symlinkSync("target-b.md", sym);
    const beforeDelete = snapshotOthers(box.dir, orig);
    unlinkSync(sym);
    assert.throws(() => assert.deepEqual(snapshotOthers(box.dir, orig), beforeDelete), "delete");
    // Unreadable subdirectory must throw EACCES instead of silently skipping
    const locked = join(box.work, "locked");
    mkdirSync(locked, { recursive: true });
    writeFileSync(join(locked, "hidden.md"), PLAN);
    symlinkSync("hidden.md", join(locked, "hidden-link.md"));
    chmodSync(locked, 0);
    try {
      assert.throws(
        () => snapshotOthers(box.dir, orig),
        (err: NodeJS.ErrnoException) => err.code === "EACCES",
      );
    } finally {
      chmodSync(locked, 0o755);
    }
  } finally {
    box.cleanup();
  }
});
