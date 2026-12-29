import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { RETAINED } from "../host/ledger.ts";
import { backlogRows as read } from "./host-files.ts";
import type { Saves } from "./ledger-segments.ts";

const row = (ref: string): string => JSON.stringify({ event: "friction", ref }) + "\n";
/** A usage row the backlog never keeps, to make a file larger than the read bound. */
const bulk = JSON.stringify({ event: "usage", pad: "x".repeat(1 << 20) }) + "\n";

function box(t: TestContext) {
  const top = fs.mkdtempSync(join(tmpdir(), "backlog-stream-"));
  t.after(() => fs.rmSync(top, { recursive: true, force: true }));
  const state = join(top, "state");
  fs.mkdirSync(state);
  const env = { HOME: join(top, "home"), XDG_CACHE_HOME: join(top, "cache") };
  return { env, ledger: join(state, "ledger.jsonl"), cache: join(top, "cache") };
}

/** A read whose command answered. */
function backlogRows(path: string, env: Readonly<Record<string, string>>) {
  const saves: Saves = [];
  const rows = read(path, env, saves);
  for (const save of saves) save();
  return rows;
}

const seen = (rows: ReturnType<typeof backlogRows>) =>
  rows.map(({ line, row: { ref } }) => [line, ref]);

void test("a ledger past the read bound is streamed and its archive is cached", (t) => {
  const { env, ledger, cache } = box(t);
  const archive = ledger + ".archive-0000000000000001";
  const count = Math.ceil(RETAINED / bulk.length) + 1;
  const fd = fs.openSync(archive, "w");
  fs.writeSync(fd, row("first"));
  for (let at = 0; at < count; at++) fs.writeSync(fd, bulk);
  fs.writeSync(fd, row("second"));
  fs.closeSync(fd);
  assert.ok(fs.statSync(archive).size > RETAINED);
  fs.writeFileSync(ledger, "{}\n" + row("live"));
  // Past the cache's racy-stat window, so the archive's lines may be saved.
  const later = Date.now() + 10_000;
  t.mock.method(Date, "now", () => later);
  const want = [
    [1, "first"],
    [count + 2, "second"],
    [count + 4, "live"],
  ];
  assert.deepEqual(seen(backlogRows(ledger, env)), want);
  const stored = fs.readdirSync(join(cache, "agent-orchestration", "ledger-summary"));
  assert.equal(stored.length, 1);
  assert.deepEqual(seen(backlogRows(ledger, env)), want);
  assert.deepEqual(seen(backlogRows(ledger, { ...env, AO_LEDGER_CACHE: "0" })), want);
});

void test("an archive with bare carriage returns is split as Python splits it", (t) => {
  const { env, ledger } = box(t);
  fs.writeFileSync(ledger + ".archive-0000000000000001", `{}\r${row("old").trim()}\r`);
  fs.writeFileSync(ledger, row("live"));
  assert.deepEqual(seen(backlogRows(ledger, env)), [
    [2, "old"],
    [3, "live"],
  ]);
});

void test("kept rows past the bound and a ledger that is not UTF-8 are refused", (t) => {
  const { env, ledger } = box(t);
  const big = JSON.stringify({ event: "friction", pad: "x".repeat(1 << 20) }) + "\n";
  const fd = fs.openSync(ledger, "w");
  for (let at = 0; at * big.length <= RETAINED; at++) fs.writeSync(fd, big);
  fs.closeSync(fd);
  assert.throws(() => backlogRows(ledger, env));
  fs.writeFileSync(ledger, Uint8Array.of(255, 10));
  assert.throws(() => backlogRows(ledger, env), { message: "ledger is not strict UTF-8" });
});
