// #617 twin replay T2: the private work folder with one copy of the config and state folders per
// engine, and a third for Python's second run. All copies start byte for byte as the real folders,
// the real folders stay as they were, a resync makes the engine's copy match Python's on the paths
// a call touched without reaching through a link, and a signal or an end at any moment of making
// the work folder takes the folder with it. The watcher ends with its folder, starts before it and
// never takes a folder it did not make.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import process from "node:process";
import test from "node:test";

import { tryLock } from "../../scratch-dir.ts";
import { ensureAgain, removeWorkdir, resync, workdir } from "./copies.ts";
import { same, snapshot, touched } from "./tree.ts";

/** `work(real, scratch)` over real folders with a plan, a lock, a link and a state file. */
async function folders(
  work: (real: { config: string; state: string }, scratch: string) => void | Promise<void>,
): Promise<void> {
  const top = mkdtempSync(join(tmpdir(), "ao-twin-copies-"));
  try {
    const real = { config: join(top, "config"), state: join(top, "state") };
    mkdirSync(join(real.config, "plans"), { recursive: true });
    mkdirSync(real.state);
    writeFileSync(join(real.config, "plans", "p.md"), "# P\n");
    writeFileSync(join(real.config, "plans", "p.md.items.lock.sqlite"), "");
    chmodSync(join(real.config, "plans", "p.md"), 0o600);
    symlinkSync("p.md", join(real.config, "plans", "l"));
    writeFileSync(join(real.state, "s.json"), "{}\n");
    mkdirSync(join(top, "scratch"));
    await work(real, join(top, "scratch"));
  } finally {
    rmSync(top, { recursive: true, force: true });
  }
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** How a process may end: by a signal to its group, as a terminal sends Ctrl-C, or on its own. */
const ENDS = ["SIGINT", "SIGTERM", "SIGHUP", "SIGKILL", "exit"] as const;

/** A module that imports `workdir`, runs `body` and then ends on its own with exit code 3. */
const script = (body: string) => `import childProcess from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { workdir } from ${JSON.stringify(join(import.meta.dirname, "copies.ts"))};
${body}
process.exitCode = 3;`;

/** A body that makes a work folder, and ends the process by `end` at the `at`-th moment: just
 *  before or just after a call that makes a folder or a file or starts a process. A signal leaves
 *  the process waiting for it; `exit` exits 4. */
const endingAt = (at: number, end: (typeof ENDS)[number], real: object, scratch: string) => `
let moments = 0;
const moment = () => {
  if (moments++ !== ${at}) return;
  if (${JSON.stringify(end)} === "exit") process.exit(4);
  process.kill(-process.pid, ${JSON.stringify(end)});
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5000);
  process.exit(5);
};
const calls = [[fs, ["mkdirSync", "mkdtempSync", "writeFileSync", "cpSync"]], [childProcess, ["spawn", "spawnSync"]]];
for (const [module, names] of calls)
  for (const name of names) {
    const real = module[name];
    module[name] = (...args) => { moment(); const done = real(...args); moment(); return done; };
  }
syncBuiltinESMExports();
workdir(${JSON.stringify(real)}, ${JSON.stringify(scratch)});`;

/** Runs `module` in a new process that leads its own group; resolves to its exit code or signal,
 *  or kills it and resolves to "still running" when it has not ended within 10 s. */
async function ended(module: string): Promise<number | string | null> {
  const child = spawn(process.execPath, ["--input-type=module", "-e", module], {
    stdio: "ignore",
    detached: true,
  });
  const exit = new Promise<number | string | null>((resolve) =>
    child.on("exit", (code, signal) => resolve(signal ?? code)),
  );
  const running = () => child.exitCode === null && child.signalCode === null;
  for (let tries = 0; tries < 200 && running(); tries++) await Promise.race([exit, wait(50)]);
  if (!running()) return exit;
  child.kill("SIGKILL");
  return "still running";
}

/** The processes whose command line names `path`: the watchers of the work folders under it. */
function naming(path: string): string[] {
  return readdirSync("/proc").filter((pid) => {
    try {
      return /^\d+$/u.test(pid) && readFileSync(`/proc/${pid}/cmdline`, "utf8").includes(path);
    } catch {
      return false;
    }
  });
}

/** Whether no watcher names `path` within a few seconds. */
async function unwatched(path: string): Promise<boolean> {
  for (let tries = 0; tries < 60 && naming(path).length > 0; tries++)
    await new Promise((resolve) => setTimeout(resolve, 50));
  return naming(path).length === 0;
}

/** The tree of `config` and `state` under one root, as a copy holds them. */
const both = (config: string, state: string) =>
  new Map([
    ...[...snapshot(config)].map(([path, entry]) => [`config/${path}`, entry] as const),
    ...[...snapshot(state)].map(([path, entry]) => [`state/${path}`, entry] as const),
  ]);

void test("each copy starts as the real folders, in a private folder", () =>
  folders(async (real, scratch) => {
    const before = both(real.config, real.state);
    const work = workdir(real, scratch);
    assert.deepEqual(readdirSync(scratch), [basename(work.root)], "the work folder, in scratch");
    const other = workdir(real, scratch);
    assert.notEqual(other.root, work.root, "another work folder");
    removeWorkdir(other);
    assert.equal(statSync(work.root).mode & 0o777, 0o700);
    assert.equal(existsSync(work.again.root), false, "again is deferred until first divergence");
    assert.equal(existsSync(work.again.tmp), false, "again tmp is deferred until first divergence");
    assert.equal(
      tryLock(join(work.root, ".owner.lock.sqlite"), false),
      undefined,
      "owner lock is held while workdir is live",
    );
    for (const copy of [work.python, work.engine]) {
      const tree = both(join(copy.root, "config"), join(copy.root, "state"));
      assert.equal(same(before, tree), true, copy.root);
      assert.equal(existsSync(copy.tmp), true);
    }
    ensureAgain(work);
    assert.equal(
      same(before, both(join(work.again.root, "config"), join(work.again.root, "state"))),
      true,
      work.again.root,
    );
    assert.equal(existsSync(work.again.tmp), true);
    assert.equal(new Set([work.python, work.engine, work.again].map(({ root }) => root)).size, 3);
    assert.equal(naming(work.root).length, 1, "one watcher");
    removeWorkdir(work);
    assert.equal(existsSync(work.root), false);
    assert.equal(await unwatched(work.root), true, "the watcher ends with the folder");
    assert.equal(same(before, both(real.config, real.state)), true, "the real folders");
  }));

void test("a resync makes the engine's copy match Python's on the touched paths", () =>
  folders((real, scratch) => {
    const work = workdir(real, scratch);
    const [python, engine] = [work.python.root, work.engine.root];
    const start = snapshot(python);
    writeFileSync(join(python, "config", "plans", "p.md"), "# Q\n");
    writeFileSync(join(python, "config", "plans", "p.tick.json"), "{}\n");
    mkdirSync(join(python, "config", "plans", "new", "deep"), { recursive: true });
    writeFileSync(join(python, "config", "plans", "new", "deep", "x.json"), "1");
    rmSync(join(python, "state", "s.json"));
    writeFileSync(join(engine, "config", "plans", "only-engine.json"), "2");
    const paths = [
      ...new Set([
        ...touched(start, snapshot(python)),
        "config/plans/only-engine.json",
        "config/plans/missing-on-both",
      ]),
    ];
    // Out of order, a new folder's files would come before the folder.
    resync(python, engine, paths.toReversed());
    const ours = snapshot(python);
    const theirs = snapshot(engine);
    assert.deepEqual([...theirs.keys()].sort(), [...ours.keys()].sort());
    for (const path of ["config/plans/p.md", "config/plans/new/deep/x.json"])
      assert.equal(theirs.get(path)?.digest, ours.get(path)?.digest, path);
    assert.equal(theirs.get("config/plans/p.md")?.mode, 0o600);
    assert.equal(readFileSync(join(engine, "config", "plans", "p.tick.json"), "utf8"), "{}\n");
    removeWorkdir(work);
  }));

void test("a resync never reaches through a link into another tree", () =>
  folders((real, scratch) => {
    const work = workdir(real, scratch);
    const [python, engine] = [work.python.root, work.engine.root];
    // Python turns a folder into a link to the real state folder; the engine's copy still has the
    // folder, with a file of the same name as one in the real folder.
    mkdirSync(join(python, "config", "moved"));
    writeFileSync(join(python, "config", "moved", "s.json"), "{}\n");
    mkdirSync(join(engine, "config", "moved"));
    writeFileSync(join(engine, "config", "moved", "s.json"), "{}\n");
    // A link on one side only, with only the file under it listed.
    symlinkSync(real.state, join(engine, "config", "in-engine"));
    mkdirSync(join(python, "config", "in-engine"));
    writeFileSync(join(python, "config", "in-engine", "s.json"), "python\n");
    symlinkSync(real.state, join(python, "config", "in-python"));
    mkdirSync(join(engine, "config", "in-python"));
    writeFileSync(join(engine, "config", "in-python", "s.json"), "engine\n");
    const middle = snapshot(python);
    rmSync(join(python, "config", "moved"), { recursive: true });
    symlinkSync(real.state, join(python, "config", "moved"));
    const before = both(real.config, real.state);
    resync(python, engine, [
      ...touched(middle, snapshot(python)),
      "config/moved/s.json",
      "config/in-engine/s.json",
      "config/in-python/s.json",
    ]);
    assert.equal(same(before, both(real.config, real.state)), true, "the real folders");
    assert.equal(snapshot(engine).get("config/moved")?.kind, "link");
    assert.equal(readFileSync(join(engine, "config", "in-python", "s.json"), "utf8"), "engine\n");
    removeWorkdir(work);
  }));

/** Whether `scratch` is empty, and no process names it, within a few seconds. */
async function cleared(scratch: string): Promise<boolean> {
  for (let tries = 0; tries < 50 && readdirSync(scratch).length > 0; tries++) await wait(100);
  return readdirSync(scratch).length === 0 && (await unwatched(scratch));
}

void test("a work folder goes however its process ends, at any moment of making it", () =>
  folders(async (real, scratch) => {
    // Each run ends at a later moment; the run past the last moment ends on its own, without
    // removing the folder. A signal goes to the whole process group, as a terminal sends Ctrl-C.
    let at = 0;
    for (let last = false; !last; at++) {
      assert.ok(at < 100, "the runs reach their end");
      const runs = await Promise.all(
        ENDS.map(async (end) => {
          const own = join(scratch, `at-${at}-${end}`);
          mkdirSync(own);
          const how = await ended(script(endingAt(at, end, real, own)));
          return { end, how, gone: await cleared(own) };
        }),
      );
      last = runs.every(({ how }) => how === 3);
      for (const { end, how, gone } of runs) {
        assert.equal(how, last ? 3 : end === "exit" ? 4 : end, `${end} at moment ${at}`);
        assert.equal(gone, true, `${end} at moment ${at}`);
      }
    }
    assert.ok(at > 10, "each call that makes something was wrapped");
  }));

void test("a work folder is made only once its watcher runs", () =>
  folders(async (real, scratch) => {
    // The watcher's shell cannot start, as when the system has no process left to give.
    const failing = `const spawn = childProcess.spawn;
childProcess.spawn = (_, ...rest) => spawn(${JSON.stringify(join(scratch, "..", "absent"))}, ...rest);
syncBuiltinESMExports();
try {
  workdir(${JSON.stringify(real)}, ${JSON.stringify(scratch)});
} catch (error) {
  process.exit(error.message === "the twin replay could not start its watcher" ? 6 : 7);
}`;
    assert.equal(await ended(script(failing)), 6);
    assert.deepEqual(readdirSync(scratch), []);
  }));

void test("a work folder never takes a folder of its name that it did not make", () =>
  folders(async (real, scratch) => {
    const other = join(scratch, `ao-twin-${"00".repeat(16)}`);
    mkdirSync(other);
    writeFileSync(join(other, "kept"), "");
    const taken = `crypto.randomBytes = (size) => Buffer.alloc(size);
syncBuiltinESMExports();
try {
  workdir(${JSON.stringify(real)}, ${JSON.stringify(scratch)});
} catch (error) {
  process.exit(error.message === "the twin replay could not make its work folder" ? 6 : 7);
}`;
    assert.equal(await ended(script(taken)), 6);
    assert.equal(await unwatched(scratch), true, "the watcher ends");
    assert.equal(existsSync(join(other, "kept")), true, "the folder of that name stays");
  }));

void test("a work folder refuses real folders that do not exist", () =>
  folders((real, scratch) => {
    assert.throws(
      () => workdir({ ...real, state: join(real.state, "absent") }, scratch),
      /the real config and state folders must exist/u,
    );
  }));

void test("a copy that fails leaves no work folder behind", () =>
  folders(async (real, scratch) => {
    const shims = join(scratch, "..", "shims");
    mkdirSync(shims);
    writeFileSync(join(shims, "cp"), "#!/bin/sh\nexit 1\n");
    chmodSync(join(shims, "cp"), 0o755);
    const path = process.env["PATH"];
    process.env["PATH"] = shims;
    try {
      assert.throws(() => workdir(real, scratch), /the twin replay could not copy a folder/u);
    } finally {
      process.env["PATH"] = path;
    }
    assert.deepEqual(readdirSync(scratch), []);
    assert.equal(await unwatched(scratch), true, "the watcher ends with the folder");
  }));

void test("immutable archive files are hardlinked read-only and real config stays writable", () =>
  folders((real, scratch) => {
    const archiveName = "events.archive-2026-11.jsonl";
    const segmentName = "ledger.jsonl.archive-2026122800000001";
    const realArchive = join(real.config, archiveName);
    writeFileSync(realArchive, '{"id":1}\n');
    writeFileSync(join(real.config, segmentName), '{"seq":1}\n');
    const realMode = statSync(realArchive).mode & 0o777;
    const work = workdir(real, scratch);
    const pyArchive = join(work.python.root, "config", archiveName);
    const enArchive = join(work.engine.root, "config", archiveName);
    const pySegment = join(work.python.root, "config", segmentName);
    const enSegment = join(work.engine.root, "config", segmentName);
    assert.equal(
      statSync(pyArchive).ino,
      statSync(enArchive).ino,
      "engine hardlinks .jsonl archive",
    );
    assert.equal(
      statSync(pySegment).ino,
      statSync(enSegment).ino,
      "engine hardlinks rotated ledger.jsonl.archive-<digits>",
    );
    assert.equal(statSync(pyArchive).mode & 0o222, 0, "hardlinked archive is read-only");
    assert.equal(statSync(pySegment).mode & 0o222, 0, "hardlinked segment is read-only");
    assert.equal(
      statSync(realArchive).mode & 0o777,
      realMode,
      "caller's real.config archive mode is untouched",
    );
    assert.notEqual(
      statSync(pyArchive).ino,
      statSync(realArchive).ino,
      "python copy is independent of real config",
    );
    assert.throws(
      () => writeFileSync(pyArchive, '{"id":1}\n{"id":2}\n'),
      { code: "EACCES" },
      "in-place write to read-only hardlink fails with EACCES",
    );
    assert.equal(readFileSync(enArchive, "utf8"), '{"id":1}\n', "peer copy is uncontaminated");
    // Replace python copy atomically and verify resync unlinks the read-only hardlink cleanly.
    const originalIno = statSync(enArchive).ino;
    rmSync(pyArchive);
    writeFileSync(pyArchive, '{"id":1}\n{"id":2}\n');
    resync(work.python.root, work.engine.root, [`config/${archiveName}`]);
    assert.notEqual(
      statSync(enArchive).ino,
      originalIno,
      "resync replaced the read-only file instead of mutating in place",
    );
    assert.equal(readFileSync(enArchive, "utf8"), '{"id":1}\n{"id":2}\n');
    // ensureAgain copies archive files independently so later Python writes never mutate again.
    ensureAgain(work);
    const agArchive = join(work.again.root, "config", archiveName);
    const agSegment = join(work.again.root, "config", segmentName);
    assert.notEqual(
      statSync(agArchive).ino,
      statSync(pyArchive).ino,
      "again copies .jsonl archive independently",
    );
    assert.notEqual(
      statSync(agSegment).ino,
      statSync(pySegment).ino,
      "again copies rotated ledger.jsonl.archive-<digits> independently",
    );
    removeWorkdir(work);
    assert.equal(existsSync(work.root), false, "removeWorkdir deletes read-only hardlinks cleanly");
  }));

void test("workdir preserves full directory mode bits including setgid", () =>
  folders((real, scratch) => {
    const restricted = join(real.config, "groupdir");
    mkdirSync(restricted);
    chmodSync(restricted, 0o2750);
    const work = workdir(real, scratch);
    const copiedDir = join(work.engine.root, "config", "groupdir");
    assert.equal(statSync(copiedDir).mode & 0o7777, 0o2750);
    removeWorkdir(work);
  }));

void test("workdir refuses copies exceeding AO_SCRATCH_MAX_BYTES", () =>
  folders((real, scratch) => {
    const saved = process.env["AO_SCRATCH_MAX_BYTES"];
    process.env["AO_SCRATCH_MAX_BYTES"] = "1";
    try {
      assert.throws(
        () => workdir(real, scratch),
        /error: scratch needs .* more than the limit of .* action:/u,
      );
      assert.deepEqual(readdirSync(scratch), [], "no work folder created when over budget");
    } finally {
      if (saved === undefined) Reflect.deleteProperty(process.env, "AO_SCRATCH_MAX_BYTES");
      else process.env["AO_SCRATCH_MAX_BYTES"] = saved;
    }
  }));

void test("ensureAgain counts unique inodes when split archive files occupy separate inodes", () => {
  const top = mkdtempSync(join(tmpdir(), "ao-twin-budget-inodes-"));
  const saved = process.env["AO_SCRATCH_MAX_BYTES"];
  try {
    const real = { config: join(top, "config"), state: join(top, "state") };
    const scratch = join(top, "scratch");
    mkdirSync(real.config);
    mkdirSync(real.state);
    mkdirSync(scratch);
    const archiveName = "ledger.jsonl.archive-2026122800000001";
    writeFileSync(join(real.config, archiveName), "z".repeat(100));
    process.env["AO_SCRATCH_MAX_BYTES"] = "150";
    const work = workdir(real, scratch);
    try {
      // Split the hardlink into two independent 100 B inodes (200 B total on disk/RAM).
      const engineArchive = join(work.engine.root, "config", archiveName);
      rmSync(engineArchive);
      writeFileSync(engineArchive, "z".repeat(100));
      assert.throws(
        () => ensureAgain(work),
        /error: scratch needs .* more than the limit of .* action:/u,
      );
    } finally {
      removeWorkdir(work);
    }
  } finally {
    if (saved === undefined) Reflect.deleteProperty(process.env, "AO_SCRATCH_MAX_BYTES");
    else process.env["AO_SCRATCH_MAX_BYTES"] = saved;
    rmSync(top, { recursive: true, force: true });
  }
});

void test("AO_SCRATCH_MAX_BYTES counts files with non-UTF-8 names", () => {
  const top = mkdtempSync(join(tmpdir(), "ao-twin-budget-raw-"));
  const saved = process.env["AO_SCRATCH_MAX_BYTES"];
  try {
    const real = { config: join(top, "config"), state: join(top, "state") };
    const scratch = join(top, "scratch");
    mkdirSync(real.config);
    mkdirSync(real.state);
    mkdirSync(scratch);
    const badPath = Buffer.concat([Buffer.from(`${real.config}/bad`), Buffer.from([0xff])]);
    writeFileSync(badPath, "x".repeat(100));
    process.env["AO_SCRATCH_MAX_BYTES"] = "150";
    assert.throws(
      () => workdir(real, scratch),
      /error: scratch needs .* more than the limit of .* action:/u,
    );
  } finally {
    if (saved === undefined) Reflect.deleteProperty(process.env, "AO_SCRATCH_MAX_BYTES");
    else process.env["AO_SCRATCH_MAX_BYTES"] = saved;
    rmSync(top, { recursive: true, force: true });
  }
});

void test("AO_SCRATCH_MAX_BYTES counts archive files at full size when cp -a fallback runs", () => {
  const top = mkdtempSync(join(tmpdir(), "ao-twin-budget-fallback-"));
  const saved = process.env["AO_SCRATCH_MAX_BYTES"];
  try {
    const real = { config: join(top, "config"), state: join(top, "state") };
    const scratch = join(top, "scratch");
    mkdirSync(real.config);
    mkdirSync(real.state);
    mkdirSync(scratch);
    const badPath = Buffer.concat([Buffer.from(`${real.config}/bad`), Buffer.from([0xff])]);
    writeFileSync(badPath, "x");
    writeFileSync(join(real.config, "ledger.jsonl.archive-2026122800000001"), "y".repeat(150));
    // Discounted hardlink estimate would be 152 B (150 + 2*1); full cp -a copy is 302 B.
    process.env["AO_SCRATCH_MAX_BYTES"] = "200";
    assert.throws(
      () => workdir(real, scratch),
      /error: scratch needs .* more than the limit of .* action:/u,
    );
  } finally {
    if (saved === undefined) Reflect.deleteProperty(process.env, "AO_SCRATCH_MAX_BYTES");
    else process.env["AO_SCRATCH_MAX_BYTES"] = saved;
    rmSync(top, { recursive: true, force: true });
  }
});
