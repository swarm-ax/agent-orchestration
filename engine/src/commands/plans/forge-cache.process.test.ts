import assert from "node:assert/strict";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import test from "node:test";

import type { Exec } from "../../core/git-exec.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { resetWrite, writeGuard } from "../../slice-router/wrote.ts";
import { forgeStates } from "./forge-cache.ts";
import { updateCache } from "./forge-file.ts";
import {
  FRESH,
  LATER,
  none,
  NOW,
  OLD,
  OPTIONS,
  reply,
  sandbox,
} from "./forge-harness.process.test.ts";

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
  for (const cache of ["{", "[]", '{"o/r": {"1": {"state": "open", "ts": "2026-12-28"}}}']) {
    const { ctx, path, read } = sandbox(t, none, cache);
    assert.throws(() => forgeStates(ctx, new Map([["o/r", new Set([1])]]), OPTIONS, NOW));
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

void test("an entry only the merge would date defers before the lock", (t) => {
  const cache = '{"o/r": {"1": {"state": "gone", "ts": "2026-12-28"}}}';
  const { ctx, path, read } = sandbox(t, none, cache);
  assert.throws(() => forgeStates(ctx, one, OPTIONS, NOW), pythonRegex("timestamp"));
  assert.equal(read(), cache);
  assert.equal(existsSync(path + ".lock.sqlite"), false);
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

void test("a failed replacement leaves Python free to run", (t) => {
  const { path } = sandbox(t, none);
  resetWrite();
  const blocked = (): Map<string, null> => {
    rmSync(path, { force: true });
    mkdirSync(path);
    return new Map();
  };
  assert.throws(() => updateCache(path, () => new Map(), blocked), pythonRegex("not writable"));
  assert.equal(writeGuard(["board"]), undefined);
});
