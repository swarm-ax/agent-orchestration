import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import process from "node:process";
import { test } from "node:test";

import { buildCachePath, scriptcCacheLimit, withBuildOutput } from "./native-build-cache.ts";

const STATE = /^state-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;

await test("the default persistent build cache avoids the scratch tmpfs roots", (t) => {
  const env = { ...process.env };
  delete env.SCRIPTC_CACHE_DIR;
  delete env.AO_TEST_TMPDIR;
  delete env.TMPDIR;
  delete env.TMP;
  delete env.TEMP;
  t.mock.property(process, "env", env);

  const path = buildCachePath(true);
  assert.ok(path !== undefined);
  assert.doesNotMatch(path, /^\/(?:dev\/shm|run\/agent-test-tmp)(?:\/|$)/u);
  assert.equal(buildCachePath(false), undefined);
});

await test("explicit persistent cache roots take precedence over the default", (t) => {
  const env = { ...process.env };
  delete env.SCRIPTC_CACHE_DIR;
  env.TMPDIR = "system-tmp";
  env.AO_TEST_TMPDIR = "test-tmp";
  t.mock.property(process, "env", env);

  const cacheName = `ao-scriptc-cache-${process.getuid?.()}`;
  assert.equal(buildCachePath(true), resolve("test-tmp", cacheName));
  env.AO_TEST_TMPDIR = "";
  assert.equal(buildCachePath(true), resolve("system-tmp", cacheName));
  env.SCRIPTC_CACHE_DIR = "explicit-cache";
  assert.equal(buildCachePath(true), "explicit-cache");
  assert.equal(buildCachePath(false), "explicit-cache");
});

await test("an unlocked build database allows reuse of the stable output and state paths", (t) => {
  const root = mkdtempSync(join(tmpdir(), "ao-build-cache-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cache = join(root, "cache");
  const state = join(root, "scratch");
  const entry = "src/native.ts";
  const target = "linux-x64-gnu";
  const [binary, compilerState] = withBuildOutput(
    cache,
    state,
    entry,
    target,
    (out, dir) => [out, dir] as const,
  );
  const stage = dirname(binary);
  assert.equal(dirname(stage), cache);
  assert.equal(dirname(compilerState), stage);
  assert.match(basename(compilerState), STATE);
  assert.ok(existsSync(join(stage, "build.lock.sqlite")));

  writeFileSync(binary, "interrupted build");
  mkdirSync(compilerState);
  writeFileSync(join(compilerState, "partial"), "interrupted build");

  withBuildOutput(cache, state, entry, target, (out, dir) => {
    assert.equal(out, binary);
    assert.equal(dir, compilerState);
    assert.equal(existsSync(out), false);
    assert.equal(existsSync(dir), false);
    writeFileSync(out, "completed build");
    mkdirSync(dir);
  });
  assert.equal(existsSync(binary), false);
  assert.equal(existsSync(compilerState), false);
});

await test("a state name that is not a generated one is replaced, and nothing outside is touched", (t) => {
  const root = mkdtempSync(join(tmpdir(), "ao-build-cache-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cache = join(root, "cache");
  const kept = join(root, "sentinel");
  const file = join(kept, "file");
  mkdirSync(kept);
  writeFileSync(file, "kept");
  const run = () =>
    withBuildOutput(cache, join(root, "scratch"), "src/native.ts", "host", (_, dir) => dir);
  const stage = dirname(run());
  const named = join(stage, "state-name");
  const inside = join(stage, "sentinel");
  mkdirSync(inside);
  const uuid = "00000000-0000-4000-8000-000000000000";
  for (const name of [
    "../../sentinel",
    kept,
    "state-../x",
    `state-${uuid}/../../../sentinel`,
    `state-${uuid}\n`,
    "sentinel",
    ".",
    "",
  ]) {
    writeFileSync(named, name);
    const state = run();
    assert.equal(readFileSync(file, "utf8"), "kept", JSON.stringify(name));
    assert.ok(existsSync(inside), JSON.stringify(name));
    assert.equal(dirname(state), stage, JSON.stringify(name));
    assert.match(basename(state), STATE, JSON.stringify(name));
  }
  rmSync(named);
  symlinkSync(file, named);
  assert.match(basename(run()), STATE);
  assert.equal(readFileSync(file, "utf8"), "kept");
});

await test("a build that throws or dies never gives its state path to the next one", (t) => {
  const root = mkdtempSync(join(tmpdir(), "ao-build-cache-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const run = (build: (dir: string) => void) => {
    let used = "";
    withBuildOutput(join(root, "cache"), root, "src/native.ts", "host", (_, dir) => {
      used = dir;
      build(dir);
    });
    return used;
  };
  const passed = run(() => undefined);
  assert.equal(
    run(() => undefined),
    passed,
  );
  let refused = "";
  assert.throws(
    () =>
      run((dir) => {
        refused = dir;
        // What a killed build leaves: the name on disk is already another one.
        assert.notEqual(readFileSync(join(dirname(dir), "state-name"), "utf8"), basename(dir));
        throw new Error("refused");
      }),
    /refused/u,
  );
  assert.equal(refused, passed);
  const next = run(() => undefined);
  assert.notEqual(next, refused);
  assert.deepEqual(
    readdirSync(dirname(next)).filter((name) => name.startsWith("state")),
    ["state-name"],
  );
});

await test("the scriptc cache limit defaults to 2048 MB and trims explicit integers", (t) => {
  const env = { ...process.env };
  delete env.SCRIPTC_CACHE_MAX_MB;
  t.mock.property(process, "env", env);
  assert.equal(scriptcCacheLimit(), "2048");

  for (const [value, expected] of [
    ["", "2048"],
    ["   ", "2048"],
    ["1024", "1024"],
    [" 1024 ", "1024"],
    ["0", "0"],
  ]) {
    env.SCRIPTC_CACHE_MAX_MB = value;
    assert.equal(scriptcCacheLimit(), expected);
  }
});

await test("the scriptc cache limit rejects invalid, negative, and fractional values", (t) => {
  const env = { ...process.env };
  t.mock.property(process, "env", env);

  for (const value of ["-1", "abc", "1.5"]) {
    env.SCRIPTC_CACHE_MAX_MB = value;
    assert.throws(scriptcCacheLimit, /SCRIPTC_CACHE_MAX_MB must be a non-negative integer/u);
  }
});
