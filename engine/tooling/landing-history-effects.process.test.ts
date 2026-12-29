import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { initHermeticGit } from "./git-hermetic.fixture.ts";
import { changes, inventory } from "./landing-history-effects.ts";

void test("F10: hash-object -w in either object store and pack-objects fail the differential", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "effects-"));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const repo = join(dir, "repo"),
    shared = join(dir, "objects");
  initHermeticGit(repo);
  mkdirSync(shared);
  const read = () => inventory(repo, [shared]);
  for (const store of [join(repo, ".git/objects"), shared]) {
    const env = { ...process.env, GIT_OBJECT_DIRECTORY: store };
    const initial = read();
    const oid = execFileSync("git", ["hash-object", "-w", "--stdin"], {
      cwd: repo,
      env,
      input: "extra object",
    });
    const loose = read();
    assert.equal(changes(initial, loose).loose, true);
    mkdirSync(join(store, "pack"), { recursive: true });
    execFileSync("git", ["pack-objects", join(store, "pack/pack")], { cwd: repo, env, input: oid });
    assert.equal(changes(loose, read()).packed, true);
  }
});

void test("allow only forward refresh of identical loose and ordinary packed objects", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "effects-"));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const pack = join(dir, ".git/objects/pack/pack-" + "a".repeat(40));
  mkdirSync(join(dir, ".git/objects/pack"), { recursive: true });
  const file = pack + ".pack";
  writeFileSync(file, "abc");
  const read = () => inventory(dir, []);
  const before = read();
  function refresh(path: string, allowed: boolean) {
    const original = read(),
      newer = new Map(original);
    const stat = original.get(path);
    assert.ok(stat);
    newer.set(path, { ...stat, mtime: stat.mtime + 1n, ctime: stat.ctime + 1n });
    assert.equal(changes(original, newer).packed, !allowed);
    assert.ok(changes(newer, original).packed);
  }
  refresh(file, true);
  writeFileSync(file, "xyz");
  assert.ok(changes(before, read()).packed);
  writeFileSync(pack + ".mtimes", "meta");
  refresh(file, false);
  refresh(pack + ".mtimes", false);
  const cruft = read();
  chmodSync(file, 0o400);
  assert.ok(changes(cruft, read()).packed);
  renameSync(file, file + ".old");
  writeFileSync(file, "xyz");
  assert.ok(changes(cruft, read()).packed);
});

void test("a write to an alternate of an alternate fails the first comparison", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "chain-"));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const repo = join(dir, "repo");
  initHermeticGit(repo);
  const shared = join(dir, "shared");
  const objects = join(dir, "objects");
  mkdirSync(join(shared, "info"), { recursive: true });
  mkdirSync(objects);
  writeFileSync(join(shared, "info/alternates"), "../objects\n");
  const before = inventory(repo, [shared]);
  execFileSync("git", ["hash-object", "-w", "--stdin"], {
    cwd: repo,
    env: { ...process.env, GIT_OBJECT_DIRECTORY: objects },
    input: "deterministic extra object",
  });
  assert.ok(changes(before, inventory(repo, [shared])).loose);
});
