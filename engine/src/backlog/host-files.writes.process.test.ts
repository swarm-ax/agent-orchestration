// What the streamed backlog read may write: nothing under a query, and only to a private cache.
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { cacheAllowed } from "../commands-ledger/history-archives.ts";
import { pythonRegex } from "../parity/regex.ts";
import { executeRpc } from "../rpc-executor.ts";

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
