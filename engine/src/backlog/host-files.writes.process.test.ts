// What the streamed backlog read may write: nothing under a query, and only to a private cache.
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { cacheAllowed } from "../commands-ledger/history-archives.ts";
import { ledgerCacheDir, loadArchiveReduced, persistReducedWrites } from "../host/ledger-cache.ts";
import { pythonRegex } from "../parity/regex.ts";
import { executeRpc } from "../rpc-executor.ts";
import { segmentReader } from "./ledger-segments.ts";

const row = (extra: object): string =>
  JSON.stringify({ event: "friction", ref: "x", ...extra }) + "\n";

function box(t: TestContext) {
  const top = fs.mkdtempSync(join(tmpdir(), "backlog-writes-"));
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

void test("F3: a read-only query backlog writes no cache", (t) => {
  const { top, env, cache } = box(t);
  const folder = join(env.HOME, ".config", "agent-orchestration");
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(join(folder, "ledger.jsonl.archive-0000000000000001"), row({ repo: "widget" }));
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

void test("F4: only a private destination of our own is written, also under a sticky parent", (t) => {
  const { top, env, ledger } = box(t);
  const parent = join(top, "parent");
  const own = join(parent, "own");
  const dir = join(own, "agent-orchestration", "ledger-summary");
  fs.mkdirSync(dir, { recursive: true });
  const allowed = (destination: number, middle: number, above: number): boolean => {
    fs.chmodSync(dir, destination);
    fs.chmodSync(join(own, "agent-orchestration"), 0o700);
    fs.chmodSync(own, middle);
    fs.chmodSync(parent, above);
    return cacheAllowed(ledger, { ...env, XDG_CACHE_HOME: own });
  };
  assert.equal(allowed(0o700, 0o700, 0o1777), true);
  assert.equal(allowed(0o755, 0o755, 0o755), true);
  assert.equal(allowed(0o1777, 0o700, 0o700), false);
  assert.equal(allowed(0o770, 0o700, 0o700), false);
  assert.equal(allowed(0o1770, 0o700, 0o700), false);
  assert.equal(allowed(0o700, 0o770, 0o700), false);
  assert.equal(allowed(0o700, 0o777, 0o700), false);
});

const ARCHIVE = ".archive-0000000000000001";

/** Saves the archive's summary, then marks it, so an answer shows whether the file was used. */
function markedCache(env: Readonly<Record<string, string>>, ledger: string): string {
  const reader = segmentReader(ledger, env);
  reader.lines(ARCHIVE, 1 << 20);
  reader.save();
  const dir = ledgerCacheDir(env) ?? "";
  const [name = "", ...rest] = fs.readdirSync(dir);
  assert.deepEqual(rest, []);
  const file = join(dir, name);
  fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("original", "from-file"));
  return file;
}

void test("F1: a summary larger than what is left of the bound is rescanned, not parsed", (t) => {
  const { env, ledger } = box(t);
  const line = row({ note: "original", pad: '"'.repeat(200) });
  const chars = line.length - 1;
  fs.writeFileSync(ledger + ARCHIVE, line);
  const bytes = fs.statSync(markedCache(env, ledger)).size;
  assert.ok(bytes > chars);
  const read = (limit: number) => segmentReader(ledger, env).lines(ARCHIVE, limit)?.kept[0]?.[1];
  assert.equal(read(bytes), line.trim().replace("original", "from-file"));
  // The escaped file no longer fits, but its row does: the archive answers exactly.
  assert.equal(read(bytes - 1), line.trim());
  assert.equal(read(chars), line.trim());
  assert.throws(() => read(chars - 1), {
    message: "backlog ledger exceeds the read bound",
  });
});

void test("F4: a summary file that another user owns, or may write, is not used", (t) => {
  const { env, ledger } = box(t);
  fs.writeFileSync(ledger + ARCHIVE, row({ note: "original" }));
  const spec = {
    id: "owner-check",
    version: 1,
    reduce: () => "scanned",
    parse: (value: unknown) => (typeof value === "string" ? value : undefined),
  };
  const load = () => loadArchiveReduced(ledger + ARCHIVE, spec, env);
  const { pending } = load();
  assert.ok(pending);
  const dir = ledgerCacheDir(env) ?? "";
  assert.equal(persistReducedWrites([pending], env), 1);
  assert.equal(load().hit, true);
  const file = join(dir, fs.readdirSync(dir)[0] ?? "");
  fs.chmodSync(file, 0o620);
  assert.equal(load().hit, false);
  fs.chmodSync(file, 0o600);
  const uid = process.geteuid?.() ?? 0;
  t.mock.method(process as Required<Pick<NodeJS.Process, "geteuid">>, "geteuid", () => uid + 1);
  assert.equal(load().hit, false);
});
