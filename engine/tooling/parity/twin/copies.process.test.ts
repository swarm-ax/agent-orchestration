// #617 twin replay T2: the private work folder with one copy of the config and state folders per
// engine. Both copies start byte for byte as the real folders, the real folders stay as they were,
// and a resync makes the engine's copy match Python's on the paths a call touched.
import assert from "node:assert/strict";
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
function folders(work: (real: { config: string; state: string }, scratch: string) => void): void {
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
    work(real, join(top, "scratch"));
  } finally {
    rmSync(top, { recursive: true, force: true });
  }
}

/** The tree of `config` and `state` under one root, as a copy holds them. */
const both = (config: string, state: string) =>
  new Map([
    ...[...snapshot(config)].map(([path, entry]) => [`config/${path}`, entry] as const),
    ...[...snapshot(state)].map(([path, entry]) => [`state/${path}`, entry] as const),
  ]);

void test("each engine's copy starts as the real folders, in a private folder", () => {
  folders((real, scratch) => {
    const before = both(real.config, real.state);
    const work = workdir(real, scratch);
    assert.equal(statSync(work.root).mode & 0o777, 0o700);
    for (const copy of [work.python, work.engine]) {
      const tree = both(join(copy.root, "config"), join(copy.root, "state"));
      assert.equal(same(before, tree), true, copy.root);
      assert.equal(existsSync(copy.tmp), true);
    }
    assert.notEqual(work.python.root, work.engine.root);
    removeWorkdir(work);
    assert.equal(existsSync(work.root), false);
    assert.equal(same(before, both(real.config, real.state)), true, "the real folders");
  });
});

void test("a resync makes the engine's copy match Python's on the touched paths", () => {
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
  });
});

void test("a work folder refuses real folders that do not exist", () => {
  folders((real, scratch) => {
    assert.throws(
      () => workdir({ ...real, state: join(real.state, "absent") }, scratch),
      /the real config and state folders must exist/u,
    );
  });
});

void test("a copy that fails leaves no work folder behind", () => {
  folders((real, scratch) => {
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
  });
});
