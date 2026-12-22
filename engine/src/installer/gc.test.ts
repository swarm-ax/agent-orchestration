import assert from "node:assert/strict";
import {
  existsSync,
  lstatSync,
  lutimesSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { collectGarbage } from "./gc.ts";

const NOW = Date.UTC(2020, 0, 31);
const HOUR = 3_600_000;
const ENTRY = `linux-x64-gnu-${"a".repeat(12)}`;

function sandbox(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "installer-gc-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function age(path: string, hours: number): void {
  const at = (NOW - hours * HOUR) / 1000;
  utimesSync(path, at, at);
}

function release(cache: string, version: string, hours: number): string {
  const dir = join(cache, version, ENTRY);
  mkdirSync(dir, { recursive: true });
  for (const name of ["orch", "orch.verified"]) {
    writeFileSync(join(dir, name), "x");
    age(join(dir, name), hours);
  }
  age(dir, hours);
  age(join(cache, version), hours);
  return dir;
}

await test("keeps current, the 2 most recent others and everything newer than 24 h", (t) => {
  const cache = sandbox(t);
  release(cache, "1.0.0", 900);
  for (const [version, hours] of [
    ["1.1.0", 800],
    ["1.2.0", 700],
    ["1.3.0", 600],
    ["1.4.0", 500],
  ] as const)
    release(cache, version, hours);
  symlinkSync(`1.0.0/${ENTRY}`, join(cache, "current"));
  writeFileSync(join(cache, "install.lock.sqlite"), "");
  const report = collectGarbage(cache, NOW);
  assert.deepEqual(report.kept.sort(), ["1.0.0", "1.3.0", "1.4.0"]);
  assert.deepEqual(report.removed.sort(), [join(cache, "1.1.0"), join(cache, "1.2.0")]);
  assert.deepEqual(readdirSync(cache).sort(), [
    "1.0.0",
    "1.3.0",
    "1.4.0",
    "current",
    "install.lock.sqlite",
  ]);

  for (const version of ["2.0.0", "2.1.0", "2.2.0", "2.3.0"]) release(cache, version, 23);
  release(cache, "2.4.0", 24);
  collectGarbage(cache, NOW);
  for (const version of ["1.0.0", "2.0.0", "2.1.0", "2.2.0", "2.3.0"])
    assert.ok(existsSync(join(cache, version)), version);
  for (const version of ["1.3.0", "1.4.0", "2.4.0"])
    assert.ok(!existsSync(join(cache, version)), version);
});

await test("a dry run reports what a real run does and changes nothing", (t) => {
  const cache = sandbox(t);
  for (const [version, hours] of [
    ["1.0.0", 900],
    ["1.1.0", 800],
    ["1.2.0", 700],
    ["1.3.0", 600],
  ] as const) {
    const staged = join(release(cache, version, hours), "orch.tmp.stale");
    writeFileSync(staged, "x");
    age(staged, 2);
    age(join(staged, ".."), hours);
  }
  const before = readdirSync(cache, { recursive: true, encoding: "utf8" }).sort();
  const dry = collectGarbage(cache, NOW, true);
  assert.deepEqual(readdirSync(cache, { recursive: true, encoding: "utf8" }).sort(), before);
  assert.deepEqual(dry.kept.sort(), ["1.2.0", "1.3.0"]);
  assert.equal(dry.removed.length, 6);
  const real = collectGarbage(cache, NOW);
  assert.deepEqual({ ...real, kept: real.kept.sort() }, dry);
  assert.deepEqual(readdirSync(cache).sort(), ["1.2.0", "1.3.0"]);
});

await test("purges staged files older than 1 h without renewing the release", (t) => {
  const cache = sandbox(t);
  const old = release(cache, "1.0.0", 900);
  const busy = release(cache, "1.1.0", 800);
  release(cache, "1.2.0", 700);
  for (const [dir, name, hours] of [
    [cache, "orch.tmp.stale", 1.01],
    [cache, "orch.tmp.fresh", 0.99],
    [old, "orch.tmp.stale", 1.01],
    [busy, "orch.tmp.fresh", 0.99],
  ] as const) {
    writeFileSync(join(dir, name), "x");
    age(join(dir, name), hours);
  }
  for (const dir of [old, busy]) age(dir, 900);
  const { removed } = collectGarbage(cache, NOW);
  assert.deepEqual(removed.sort(), [
    join(cache, "1.0.0"),
    join(old, "orch.tmp.stale"),
    join(cache, "orch.tmp.stale"),
  ]);
  assert.ok(existsSync(join(cache, "orch.tmp.fresh")));
  assert.ok(existsSync(join(busy, "orch.tmp.fresh")));
});

await test("never follows links and leaves unexpected entries alone", (t) => {
  const cache = sandbox(t);
  const outside = sandbox(t);
  release(outside, "9.9.9", 900);
  for (const version of ["1.0.0", "1.1.0"]) release(cache, version, 100);
  symlinkSync(join(outside, "9.9.9"), join(cache, "0.0.1"));
  mkdirSync(join(cache, "0.0.2"));
  symlinkSync(join(outside, "9.9.9", ENTRY), join(cache, "0.0.2", ENTRY));
  writeFileSync(join(release(cache, "0.0.3", 900), "notes.txt"), "mine");
  mkdirSync(join(cache, "my-files"));
  writeFileSync(join(cache, "0.0.4"), "a file");
  const report = collectGarbage(cache, NOW);
  assert.deepEqual(report.removed, []);
  assert.deepEqual(report.ignored.sort(), ["0.0.1", "0.0.2", "0.0.3", "0.0.4"]);
  assert.ok(lstatSync(join(cache, "0.0.1")).isSymbolicLink());
  assert.ok(existsSync(join(cache, "my-files")));
  assert.ok(existsSync(join(outside, "9.9.9", ENTRY, "orch")));
});

await test("an ignored release keeps its stale staged files", (t) => {
  const cache = sandbox(t);
  const first = release(cache, "1.0.0", 900);
  const later = join(cache, "1.0.0", ENTRY.replace("x64", "x86"));
  mkdirSync(later);
  writeFileSync(join(later, "notes.txt"), "mine");
  const linked = release(cache, "1.1.0", 900);
  symlinkSync("/nowhere", join(linked, "orch.tmp.link"));
  const old = (NOW - 2 * HOUR) / 1000;
  lutimesSync(join(linked, "orch.tmp.link"), old, old);
  const staged = join(first, "orch.tmp.stale");
  writeFileSync(staged, "x");
  age(staged, 2);
  const report = collectGarbage(cache, NOW);
  assert.deepEqual(report.removed, []);
  assert.deepEqual(report.ignored.sort(), ["1.0.0", "1.1.0"]);
  assert.ok(existsSync(staged));
  assert.ok(lstatSync(join(linked, "orch.tmp.link")).isSymbolicLink());
});

await test("deletes nothing when current is not an installer link", (t) => {
  for (const link of ["/etc", "../elsewhere/x", `1.0.0/${ENTRY}/..`, undefined]) {
    const cache = sandbox(t);
    for (const version of ["1.0.0", "1.1.0", "1.2.0", "1.3.0"]) release(cache, version, 900);
    if (link === undefined) mkdirSync(join(cache, "current"));
    else symlinkSync(link, join(cache, "current"));
    assert.throws(
      () => collectGarbage(cache, NOW),
      (error: Error) => error.message.includes("not a link this installer wrote"),
    );
    assert.equal(readdirSync(cache).length, 5);
  }
});
