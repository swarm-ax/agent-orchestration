// Review findings on the streamed backlog read: its bound, encodings, writes and file opening.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { cacheAllowed } from "../commands-ledger/history-archives.ts";
import { RETAINED } from "../host/ledger.ts";
import { pythonRegex } from "../parity/regex.ts";
import { executeRpc } from "../rpc-executor.ts";
import { backlogRows, optional } from "./host-files.ts";
import { segmentReader } from "./ledger-segments.ts";

const row = (extra: object = {}): string =>
  JSON.stringify({ event: "friction", ref: "x", ...extra }) + "\n";
const ARCHIVE = ".archive-0000000000000001";

function box(t: TestContext) {
  const top = fs.mkdtempSync(join(tmpdir(), "backlog-hard-"));
  t.after(() => fs.rmSync(top, { recursive: true, force: true }));
  const state = join(top, "state");
  const home = join(top, "home");
  fs.mkdirSync(state);
  fs.mkdirSync(home);
  const env = { HOME: home, XDG_STATE_HOME: state, XDG_CACHE_HOME: join(top, "cache") };
  // Past the cache's racy-stat window, so an archive's lines may be saved.
  const later = Date.now() + 10_000;
  t.mock.method(Date, "now", () => later);
  return { top, env, ledger: join(state, "ledger.jsonl"), cache: join(top, "cache") };
}

/** About `mib` MiB of kept rows, lines ending in `end`. */
function kept(path: string, mib: number, end = "\n"): void {
  const line = row({ pad: "x".repeat(1 << 20) }).trim() + end;
  const fd = fs.openSync(path, "w");
  for (let at = 0; at < mib; at++) fs.writeSync(fd, line);
  fs.closeSync(fd);
}

const exceeds = { message: "backlog ledger exceeds the read bound" };

void test("F1: the bound covers every segment read whole for its carriage returns", (t) => {
  const { env, ledger } = box(t);
  kept(ledger + ARCHIVE, 33, "\r");
  kept(ledger + ".archive-0000000000000002", 33, "\r");
  assert.throws(() => backlogRows(ledger, env));
});

void test("F1: a long line is refused before its buffer passes the bound", (t) => {
  const { env, ledger } = box(t);
  fs.writeFileSync(ledger, Buffer.alloc(RETAINED + 2, "x"));
  const alloc = t.mock.method(Buffer, "alloc");
  assert.throws(() => backlogRows(ledger, env));
  const largest = Math.max(...alloc.mock.calls.map((call) => Number(call.arguments[0])));
  assert.ok(largest <= RETAINED, `allocated ${largest}`);
});

void test("F1: a scan stops at what is left of the bound, and a new attempt saves nothing old", (t) => {
  const { env, ledger, cache } = box(t);
  fs.writeFileSync(ledger + ARCHIVE, row());
  const short = segmentReader(ledger, env);
  assert.throws(() => short.lines(ARCHIVE, 10), exceeds);
  short.save();
  const reader = segmentReader(ledger, env);
  reader.lines(ARCHIVE, RETAINED);
  reader.restart();
  reader.save();
  assert.equal(fs.existsSync(cache), false);
});

void test("F2: a line that may be UTF-16 is left to Python, not dropped", (t) => {
  const { env, ledger } = box(t);
  const wide = (text: string) => Buffer.from(text, "utf16le");
  fs.writeFileSync(
    ledger + ARCHIVE,
    Buffer.concat([wide('{"a":"'), Buffer.from('"friction"'), wide('"}\n')]),
  );
  assert.throws(() => backlogRows(ledger, env), {
    message: "ledger row could use Python's alternate JSON encoding",
  });
});

void test("F3: a read-only query backlog writes no cache", (t) => {
  const { top, env, cache } = box(t);
  const folder = join(env.HOME, ".config", "agent-orchestration");
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(join(folder, "ledger.jsonl" + ARCHIVE), row({ repo: "widget" }));
  const reply = executeRpc(
    Buffer.from(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "query",
        params: {
          command: "backlog",
          argv: ["--repo", "widget", "--now", "2026-12-26T12:00:00Z"],
        },
      }),
    ),
    { cwd: top, env: { ...env, PATH: process.env.PATH ?? "" }, umask: 0o077 },
  );
  assert.match(reply ?? "", pythonRegex('"status":0'));
  assert.equal(fs.existsSync(cache), false);
});

void test("F4: a cache inside a checkout, another's folder or an open folder is not written", (t) => {
  const { top, env, ledger } = box(t);
  assert.equal(cacheAllowed(ledger, env), true);
  const repo = join(top, "repo");
  fs.mkdirSync(join(repo, ".git"), { recursive: true });
  assert.equal(cacheAllowed(ledger, { ...env, XDG_CACHE_HOME: join(repo, "cache") }), false);
  const open = join(top, "open");
  fs.mkdirSync(open);
  fs.chmodSync(open, 0o777);
  assert.equal(cacheAllowed(ledger, { ...env, XDG_CACHE_HOME: join(open, "cache") }), false);
  const uid = process.geteuid?.() ?? 0;
  t.mock.method(process as Required<Pick<NodeJS.Process, "geteuid">>, "geteuid", () => uid + 1);
  assert.equal(cacheAllowed(ledger, env), false);
});

/** `lstat` answers as it did before `link` was swapped in for the plain file `was`. */
function swapped(t: TestContext, link: string, was: string): void {
  const real = fs.lstatSync;
  t.mock.method(fs, "lstatSync", ((path: fs.PathLike, options?: fs.StatOptions) =>
    real(path === link ? was : path, options)) as typeof fs.lstatSync);
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
}

void test("F5: a link or FIFO swapped in after the check is neither followed nor waited for", (t) => {
  const { top, env, ledger } = box(t);
  const index = join(top, "index");
  fs.writeFileSync(index, '{"version":1,"through":"0000000000000001","sources":{}}');
  fs.writeFileSync(ledger + ".rollup-0000000000000001", row());
  fs.symlinkSync(index, ledger + ".rollup");
  swapped(t, ledger + ".rollup", index);
  assert.throws(() => backlogRows(ledger, env), { message: "backlog file needs Python" });
  const fifo = join(top, "fifo");
  execFileSync("mkfifo", [fifo]);
  assert.throws(() => optional(fifo), { message: "backlog file needs Python" });
});
