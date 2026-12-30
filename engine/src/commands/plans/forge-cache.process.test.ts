import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import test from "node:test";

import {
  Deferral,
  FRESH,
  LATER,
  none,
  NOW,
  OLD,
  OPTIONS,
  reply,
  sandbox,
} from "../../../tooling/test-fixtures/plans-forge.fixture.ts";
import type { Exec } from "../../core/git-exec.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { resetWrite, writeGuard } from "../../slice-router/wrote.ts";
import { forgeStates } from "./forge-cache.ts";
import { updateCache } from "./forge-file.ts";

void test("a fresh entry answers without a forge call, a write or a lock", (t) => {
  const cache = `{"o/r": {"10": {"state": "open", "ts": "${FRESH}"}}}\n`;
  const { ctx, path, read } = sandbox(t, none, cache);
  const states = forgeStates(ctx, new Map([["o/r", new Set([10])]]), OPTIONS, NOW);
  assert.deepEqual([...states], [["o/r#10", "open"]]);
  assert.equal(read(), cache);
  assert.equal(existsSync(path + ".lock.sqlite"), false);
});

void test("a stale entry is refreshed in Python's order and format", (t) => {
  const cache =
    `{"z/z": {"5": 1.0}, "o/r": {"20": {"state": "open", "note": "é", "ts": "${OLD}"}, ` +
    `"3": {"state": "merged", "ts": "${OLD}"}, "4": {"state": "gone"}}}`;
  const exec: Exec = () =>
    reply({ data: { repository: { r20: { issueState: "CLOSED", body: "Priority: P1" } } } });
  const { ctx, path, read } = sandbox(t, exec, cache);
  forgeStates(ctx, new Map([["o/r", new Set([20])]]), OPTIONS, NOW);
  assert.equal(
    read(),
    `{"z/z": {"5": 1.0}, "o/r": {"20": {"state": "closed", "note": "\\u00e9", "ts": "${NOW.iso}", ` +
      `"priority_fields": {"priority": "p1"}}, "3": {"state": "merged", "ts": "${OLD}"}, "4": {"state": "gone"}}}\n`,
  );
  assert.equal(statSync(path).mode & 0o777, 0o600);
});

void test("a newer entry written during the fetch wins", (t) => {
  let path = "";
  const exec: Exec = () => {
    writeFileSync(path, `{"o/r": {"1": {"state": "merged", "ts": "${LATER}"}}}\n`);
    return reply({ data: { repository: { r1: { issueState: "OPEN" } } } });
  };
  const box = sandbox(t, exec);
  path = box.path;
  forgeStates(box.ctx, new Map([["o/r", new Set([1])]]), OPTIONS, NOW);
  assert.match(box.read(), pythonRegex('"merged"'));
});

void test("an ambiguous cache defers before the forge, the lock and any write", (t) => {
  for (const cache of [
    "{",
    "[]",
    '{"o/r": {"1": {"state": "open", "ts": "2026-12-28T13+00:00"}}}',
  ]) {
    const { ctx, path, read } = sandbox(t, none, cache);
    assert.throws(() => forgeStates(ctx, new Map([["o/r", new Set([1])]]), OPTIONS, NOW), Deferral);
    assert.equal(read(), cache);
    assert.equal(existsSync(path + ".lock.sqlite"), false);
  }
});

void test("a lock path that is no file defers without writing", (t) => {
  const exec: Exec = () => reply({ data: { repository: { r1: { issueState: "OPEN" } } } });
  const { ctx, path } = sandbox(t, exec);
  mkdirSync(path + ".lock.sqlite");
  assert.throws(
    () => forgeStates(ctx, new Map([["o/r", new Set([1])]]), OPTIONS, NOW),
    pythonRegex("lock"),
  );
  assert.equal(existsSync(path), false);
});

const open: Exec = () => reply({ data: { repository: { r1: { issueState: "OPEN" } } } });
const one = new Map([["o/r", new Set([1])]]);

void test("an entry with no offset is overwritten, as Python does", (t) => {
  for (const ts of ["2026-12-28", "2026-12-28T13", "2026-12-28T13:00:00"])
    for (const state of ["open", "gone"]) {
      const cache = `{"o/r": {"1": {"state": "${state}", "ts": "${ts}"}}}`;
      const { ctx, read } = sandbox(t, open, cache);
      assert.deepEqual([...forgeStates(ctx, one, OPTIONS, NOW)], [["o/r#1", "open"]]);
      assert.equal(read(), `{"o/r": {"1": {"state": "open", "ts": "${NOW.iso}"}}}\n`);
    }
});

void test("a stamp with an offset only Python reads defers before the lock", (t) => {
  const cache = '{"o/r": {"1": {"state": "gone", "ts": "2026-12-28T13+00:00"}}}';
  const { ctx, path, read } = sandbox(t, none, cache);
  assert.throws(() => forgeStates(ctx, one, OPTIONS, NOW), pythonRegex("timestamp"));
  assert.equal(read(), cache);
  assert.equal(existsSync(path + ".lock.sqlite"), false);
});

// `check` runs just before the lock, so what it writes is what a concurrent writer left.
const raced = (path: string, text: string) => () => writeFileSync(path, text);

void test("a cache broken by the time the lock is held reads as empty", (t) => {
  for (const broken of ["[]", "{", "\ufeff{}", Buffer.from([0xff])]) {
    const { path, read } = sandbox(t, none);
    let latest: unknown;
    const stored = updateCache(
      path,
      () => writeFileSync(path, broken),
      (cache) => {
        latest = cache;
        return new Map([["o/r", new Map()]]);
      },
    );
    assert.equal(stored, true);
    assert.deepEqual(latest, new Map());
    assert.equal(read(), '{"o/r": {}}\n');
  }
});

void test("under the lock, big ints survive and an unreadably deep cache is left alone", (t) => {
  const { path, read } = sandbox(t, none);
  updateCache(path, raced(path, '{"a": 9007199254740993}'), (cache) => cache);
  assert.equal(read(), '{"a": 9007199254740993}\n');
  const deep = "[".repeat(300) + "]".repeat(300);
  assert.equal(
    updateCache(path, raced(path, deep), () => assert.fail("no change")),
    false,
  );
  assert.equal(read(), deep);
});

void test("a cache broken during the fetch defers before the lock", (t) => {
  let path = "";
  const box = sandbox(t, (request) => {
    writeFileSync(path, "[]");
    return open(request);
  });
  path = box.path;
  assert.throws(() => forgeStates(box.ctx, one, OPTIONS, NOW), pythonRegex("JSON object"));
  assert.equal(box.read(), "[]");
  assert.equal(existsSync(path + ".lock.sqlite"), false);
});

void test("a dangling cache link is unreadable, not absent", (t) => {
  const { ctx, path } = sandbox(t, none);
  symlinkSync(path + ".gone", path);
  assert.throws(() => forgeStates(ctx, one, OPTIONS, NOW), pythonRegex("unreadable"));
  assert.equal(lstatSync(path).isSymbolicLink(), true);
  assert.equal(existsSync(path + ".lock.sqlite"), false);
});

void test("a failed replacement is reported, not deferred", (t) => {
  const { path } = sandbox(t, none);
  resetWrite();
  const blocked = (): Map<string, null> => {
    rmSync(path, { force: true });
    mkdirSync(path);
    return new Map();
  };
  assert.equal(
    updateCache(path, () => undefined, blocked),
    false,
  );
  assert.equal(writeGuard(["board"]), undefined);
});

void test("a write that fails under the lock still answers the states read", (t) => {
  const { ctx, path, read } = sandbox(t, open);
  updateCache(path, raced(path, "{}"), () => new Map());
  chmodSync(dirname(path), 0o500);
  try {
    assert.deepEqual([...forgeStates(ctx, one, OPTIONS, NOW)], [["o/r#1", "open"]]);
    // Root ignores the mode, so only the answer holds there.
    if (process.getuid?.() !== 0) assert.equal(read(), "{}\n");
  } finally {
    chmodSync(dirname(path), 0o700);
  }
});

void test("forge replies in Python's JSON encodings refresh the cache", (t) => {
  const payload = JSON.stringify({ data: { repository: { r1: { issueState: "CLOSED" } } } });
  const utf32be = Buffer.alloc(payload.length * 4);
  for (let at = 0; at < payload.length; at++) utf32be.writeUInt32BE(payload.charCodeAt(at), at * 4);
  for (const stdout of [Buffer.from(payload, "utf16le"), utf32be]) {
    const { ctx } = sandbox(t, () => ({
      kind: "exit",
      status: 0,
      stdout,
      stderr: new Uint8Array(),
    }));
    assert.deepEqual([...forgeStates(ctx, one, OPTIONS, NOW)], [["o/r#1", "closed"]]);
  }
});
