import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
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
  closeLockedGuard,
  snapshotOthers,
  verifyLockedGuard,
} from "./item-paths-snapshot.fixture.ts";

const ASSETS = "providers: []\n";
const PLAN = plan([row("a", "First")]);
const repoRoot = new URL("../../../../", import.meta.url).pathname;
const cliTs = join(repoRoot, "engine/src/cli.ts");
const fixtureTs = join(repoRoot, "engine/src/commands/plans/item-paths-snapshot.fixture.ts");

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

function runCliWithHook(box: ReturnType<typeof makeBox>, hook: string, args: string[]) {
  const flag = `--import=data:text/javascript,${encodeURIComponent(hook)}`;
  return spawnSync(process.execPath, [flag, "--experimental-strip-types", cliTs, "item", ...args], {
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
  });
}

void test("F4: pathExists ignores real EIO but propagates ERR_INVALID_URL_SCHEME TypeError", () => {
  const box = makeBox();
  try {
    const planFile = join(box.work, "state", "plans", "garden.md");
    writeFileSync(planFile, PLAN);
    const probe = join(box.work, "garden");
    const eioHook = `import fs from "node:fs"; import { syncBuiltinESMExports } from "node:module";
const orig = fs.statSync;
fs.statSync = (p, ...r) => {
  if (String(p) === ${JSON.stringify(probe)}) throw Object.assign(new Error("EIO"), { code: "EIO", errno: -5 });
  return orig(p, ...r);
};
syncBuiltinESMExports();`;
    const ok = runCliWithHook(box, eioHook, ["garden", "a", "--state", "done", ...NOW]);
    assert.equal(ok.status, 0, `${ok.stdout}${ok.stderr}`);
    assert.ok(readFileSync(planFile, "utf8").includes("done"));

    const typeHook = `import fs from "node:fs"; import { syncBuiltinESMExports } from "node:module";
const orig = fs.statSync;
fs.statSync = (p, ...r) => {
  if (String(p) === ${JSON.stringify(probe)}) throw Object.assign(new TypeError("bad url"), { code: "ERR_INVALID_URL_SCHEME" });
  return orig(p, ...r);
};
syncBuiltinESMExports();`;
    const bad = runCliWithHook(box, typeHook, ["garden", "a", "--state", "done", ...NOW]);
    assert.equal(bad.status, 1);
    assert.ok(bad.stderr.includes("bad url"), bad.stderr);
  } finally {
    box.cleanup();
  }
});

void test("F1/F2/F3: snapshotOthers handles raw Buffer names, mutations, specials, and EACCES", () => {
  const box = makeBox();
  try {
    const orig = realpathSync.native(join(box.work, "state", "plans"), { encoding: "buffer" });
    // Non-UTF-8 0xff filename and literal U+FFFD filename must both appear distinctly,
    // and passing raw Buffer origReal for 0xff excludes ONLY 0xff (even with trailing `/`).
    const fffdPath = join(box.work, "\ufffd.md");
    const ffPath = Buffer.concat([
      Buffer.from(box.work, "utf8"),
      Buffer.from("/"),
      Buffer.from([0xff]),
      Buffer.from(".md"),
    ]);
    writeFileSync(fffdPath, PLAN);
    writeFileSync(ffPath, PLAN);
    const snapBefore = snapshotOthers(box.dir, orig);
    assert.ok(Buffer.from(fffdPath, "utf8").toString("hex") in snapBefore);
    assert.ok(ffPath.toString("hex") in snapBefore);
    const snapExclFf = snapshotOthers(box.dir, ffPath);
    assert.ok(Buffer.from(fffdPath, "utf8").toString("hex") in snapExclFf);
    assert.ok(!(ffPath.toString("hex") in snapExclFf));
    const snapExclSlash = snapshotOthers(box.dir, Buffer.concat([ffPath, Buffer.from("/")]));
    assert.ok(Buffer.from(fffdPath, "utf8").toString("hex") in snapExclSlash);
    assert.ok(!(ffPath.toString("hex") in snapExclSlash));
    writeFileSync(ffPath, `${PLAN}\nt-9`);
    assert.notDeepEqual(snapshotOthers(box.dir, orig), snapBefore, "0xff file mutation");
    unlinkSync(fffdPath);
    unlinkSync(ffPath);

    // Compute before & after outside assertions so any read error fails loudly.
    const probes: [string, Buffer, Buffer][] = [
      [join(box.home, "rival.md"), Buffer.from(PLAN), Buffer.from(`${PLAN}\nt-9`)],
      [join(box.work, "garden.lock.md"), Buffer.from(PLAN), Buffer.from(`${PLAN}\nt-9`)],
      [join(box.work, "garden.bin"), Buffer.from([0xff]), Buffer.from([0xfe])],
    ];
    for (const [p, a, b] of probes) {
      writeFileSync(p, a);
      const before = snapshotOthers(box.dir, orig);
      writeFileSync(p, b);
      assert.notDeepEqual(snapshotOthers(box.dir, orig), before, p);
    }
    const sym = join(box.work, "sym.md");
    const bCreate = snapshotOthers(box.dir, orig);
    symlinkSync("target-a.md", sym);
    assert.notDeepEqual(snapshotOthers(box.dir, orig), bCreate, "sym create");
    const bRetarget = snapshotOthers(box.dir, orig);
    unlinkSync(sym);
    symlinkSync("target-b.md", sym);
    assert.notDeepEqual(snapshotOthers(box.dir, orig), bRetarget, "sym retarget");
    const bType = snapshotOthers(box.dir, orig);
    unlinkSync(sym);
    writeFileSync(sym, "target-b.md");
    assert.notDeepEqual(snapshotOthers(box.dir, orig), bType, "sym type");
    unlinkSync(sym);
    symlinkSync("target-b.md", sym);
    const bDel = snapshotOthers(box.dir, orig);
    unlinkSync(sym);
    assert.notDeepEqual(snapshotOthers(box.dir, orig), bDel, "sym delete");

    const emptyDir = join(box.work, "empty");
    const bDirAdd = snapshotOthers(box.dir, orig);
    mkdirSync(emptyDir);
    assert.notDeepEqual(snapshotOthers(box.dir, orig), bDirAdd, "dir add");
    const bDirRm = snapshotOthers(box.dir, orig);
    rmdirSync(emptyDir);
    assert.notDeepEqual(snapshotOthers(box.dir, orig), bDirRm, "dir rm");

    const fifo = join(box.work, "pipe");
    const bFifoAdd = snapshotOthers(box.dir, orig);
    if (spawnSync("mkfifo", [fifo]).status === 0) {
      const bFifoRm = snapshotOthers(box.dir, orig);
      assert.notDeepEqual(bFifoRm, bFifoAdd, "fifo add");
      unlinkSync(fifo);
      assert.notDeepEqual(snapshotOthers(box.dir, orig), bFifoRm, "fifo rm");
    }

    const locked = join(box.work, "locked");
    mkdirSync(locked, { recursive: true });
    writeFileSync(join(locked, "hidden.md"), PLAN);
    chmodSync(locked, 0);
    try {
      assert.throws(
        () => snapshotOthers(box.dir, orig),
        (e: NodeJS.ErrnoException) => e.code === "EACCES",
      );
    } finally {
      chmodSync(locked, 0o755);
    }
    const secret = join(box.work, "secret.md");
    writeFileSync(secret, PLAN);
    chmodSync(secret, 0);
    try {
      assert.throws(
        () => snapshotOthers(box.dir, orig),
        (e: NodeJS.ErrnoException) => e.code === "EACCES",
      );
    } finally {
      chmodSync(secret, 0o644);
    }
  } finally {
    box.cleanup();
  }
});

void test("F2/F3: captureLockedGuard closes fd on chmod EIO; verifyLockedGuard catches all mutations", () => {
  const box = makeBox();
  const orig = realpathSync.native(join(box.work, "state", "plans"), { encoding: "buffer" });
  const locked = join(box.work, "noaccess");
  try {
    mkdirSync(join(locked, "inner"), { recursive: true });
    chmodSync(locked, 0);
    // chmod EIO on restore must fire while pinned fd is open and close it (zero fd delta).
    const beforeFds = readdirSync("/proc/self/fd").length;
    const hook = `import fs from "node:fs"; import { syncBuiltinESMExports } from "node:module";
const orig = fs.chmodSync; const state = { calls: [], fdDuring: -1 };
globalThis.__fdProbe = state;
fs.chmodSync = (p, m) => {
  if (String(p) === ${JSON.stringify(locked)}) {
    state.calls.push(m);
    if (state.calls.length === 2) {
      state.fdDuring = fs.readdirSync("/proc/self/fd").length;
      throw Object.assign(new Error("boom"), { code: "EIO", errno: -5 });
    }
  }
  return orig(p, m);
};
syncBuiltinESMExports();`;
    const flag = `--import=data:text/javascript,${encodeURIComponent(hook)}`;
    const fdRes = spawnSync(
      process.execPath,
      [
        flag,
        "--experimental-strip-types",
        "-e",
        `import { readdirSync } from "node:fs";
import { captureLockedGuard } from ${JSON.stringify(fixtureTs)};
const b = readdirSync("/proc/self/fd").length;
let caught;
try { captureLockedGuard(${JSON.stringify(box.dir)}, Buffer.from(${JSON.stringify(orig.toString("hex"))}, "hex"), ${JSON.stringify(locked)}); } catch (e) { caught = e; }
const a = readdirSync("/proc/self/fd").length;
const s = globalThis.__fdProbe;
if (s.calls.length !== 3 || s.calls[0] !== 0o700 || s.calls[1] !== 0 || s.calls[2] !== 0) throw new Error("unexpected calls: " + JSON.stringify(s.calls));
if (s.fdDuring !== b + 1) throw new Error("fd not open during EIO: before=" + b + " during=" + s.fdDuring);
if (!caught || caught.code !== "EIO" || caught.errno !== -5 || caught.message !== "boom") throw new Error("unexpected err: " + caught);
if (a !== b) throw new Error("fd leak: " + b + " -> " + a);`,
      ],
      { encoding: "utf8" },
    );
    assert.equal(fdRes.status, 0, fdRes.stderr);
    assert.equal(readdirSync("/proc/self/fd").length, beforeFds);
    chmodSync(locked, 0);

    // 1. chmod 0700 + rival fails mode check
    const g1 = captureLockedGuard(box.dir, orig, locked);
    try {
      chmodSync(locked, 0o700);
      writeFileSync(join(locked, "inner", "rival.md"), PLAN);
      assert.throws(
        () => verifyLockedGuard(box.dir, orig, g1),
        (e: Error) => e.message.includes("locked dir mode changed"),
      );
    } finally {
      closeLockedGuard(g1);
    }
    unlinkSync(join(locked, "inner", "rival.md"));
    chmodSync(locked, 0);

    // 2. add rival AND restore chmod 0o000 fails subtree check
    const g2 = captureLockedGuard(box.dir, orig, locked);
    try {
      chmodSync(locked, 0o700);
      writeFileSync(join(locked, "inner", "rival.md"), PLAN);
      chmodSync(locked, 0);
      assert.throws(
        () => verifyLockedGuard(box.dir, orig, g2),
        (e: Error) => e.message.includes("subtree changed"),
      );
    } finally {
      closeLockedGuard(g2);
    }
    chmodSync(locked, 0o700);
    unlinkSync(join(locked, "inner", "rival.md"));
    chmodSync(locked, 0);

    // 3. Delete + recreate with exact same mode and content fails pinned fd check
    const g3 = captureLockedGuard(box.dir, orig, locked);
    try {
      chmodSync(locked, 0o700);
      rmSync(locked, { recursive: true, force: true });
      mkdirSync(join(locked, "inner"), { recursive: true });
      chmodSync(locked, 0);
      assert.throws(
        () => verifyLockedGuard(box.dir, orig, g3),
        (e: Error) =>
          e.message.includes("was unlinked/recreated") ||
          e.message.includes("inode changed") ||
          e.message.includes("device changed"),
      );
    } finally {
      closeLockedGuard(g3);
    }

    // 4. Deleting noaccess fails with ENOENT
    const g4 = captureLockedGuard(box.dir, orig, locked);
    try {
      chmodSync(locked, 0o700);
      rmSync(locked, { recursive: true, force: true });
      assert.throws(
        () => verifyLockedGuard(box.dir, orig, g4),
        (e: NodeJS.ErrnoException) => e.code === "ENOENT",
      );
    } finally {
      closeLockedGuard(g4);
    }
  } finally {
    try {
      chmodSync(locked, 0o700);
    } catch {
      // ignore if deleted
    }
    box.cleanup();
  }
});
