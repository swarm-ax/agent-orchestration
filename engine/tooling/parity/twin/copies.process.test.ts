// #617 twin replay T2: the private work folder with one copy of the config and state folders per
// engine, and a third for Python's second run. All copies start byte for byte as the real folders,
// the real folders stay as they were, a resync makes the engine's copy match Python's on the paths
// a call touched without reaching through a link, and a signal that stops the process takes the
// work folder with it. The watcher ends with its folder.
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
import { join } from "node:path";
import process from "node:process";
import test from "node:test";

import { removeWorkdir, resync, workdir } from "./copies.ts";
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

/** Sends `signal` to each process in the group `leader` leads, as a terminal does on Ctrl-C. */
function signalled(leader: number, signal: NodeJS.Signals): void {
  for (const pid of readdirSync("/proc").filter((name) => /^\d+$/u.test(name))) {
    let stat = "";
    try {
      stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    } catch {
      continue;
    }
    // After the command's name: state, parent, group.
    const group = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[2]);
    if (group === leader) process.kill(Number(pid), signal);
  }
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
    assert.equal(statSync(work.root).mode & 0o777, 0o700);
    for (const copy of [work.python, work.engine, work.again]) {
      const tree = both(join(copy.root, "config"), join(copy.root, "state"));
      assert.equal(same(before, tree), true, copy.root);
      assert.equal(existsSync(copy.tmp), true);
    }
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

void test("a work folder goes when its process ends, by a signal to its group or untidily", () =>
  folders(async (real, scratch) => {
    const copies = join(import.meta.dirname, "copies.ts");
    const made = `import { workdir } from ${JSON.stringify(copies)};
workdir(${JSON.stringify(real)}, ${JSON.stringify(scratch)});`;
    const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    for (const signal of ["SIGTERM", "SIGINT", undefined] as const) {
      // A signal goes to the whole process group, as a terminal sends Ctrl-C; without one the
      // process ends on its own without removing the folder.
      const script = signal === undefined ? made : `${made}\nsetInterval(() => {}, 1000);`;
      const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
        stdio: "ignore",
        detached: true,
      });
      const exited = new Promise((resolve) => child.on("exit", (code) => resolve(code)));
      if (signal !== undefined) {
        for (let tries = 0; tries < 100 && readdirSync(scratch).length === 0; tries++)
          await wait(100);
        assert.equal(readdirSync(scratch).length, 1, "the work folder was made");
        signalled(child.pid ?? 0, signal);
      }
      const ended = await Promise.race([exited, wait(10_000).then(() => "still running")]);
      if (ended === "still running") child.kill("SIGKILL");
      assert.equal(ended, signal === undefined ? 0 : null, "the process ended");
      for (let tries = 0; tries < 50 && readdirSync(scratch).length > 0; tries++) await wait(100);
      assert.deepEqual(readdirSync(scratch), [], signal ?? "an untidy end");
    }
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
