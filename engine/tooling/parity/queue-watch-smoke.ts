// Smoke test of `queue-watch` in a built binary: real TLS to GitHub, a folder change waking the
// service, the second instance refused and a clean SIGTERM. Everything else runs against a loopback
// fake, under a temporary HOME.
//   node tooling/parity/queue-watch-smoke.ts <binary>
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const HEAD = "a".repeat(40);
const pull = (number: number, labels: string[]) => ({
  number,
  state: "open",
  merged_at: null,
  html_url: `https://github.com/o/r/pull/${number}`,
  head: { sha: HEAD },
  labels: labels.map((name) => ({ name })),
});
const PULLS = [pull(1, ["land"]), pull(2, [])];

async function until(what: string, done: () => boolean, ms = 20_000): Promise<void> {
  for (const end = Date.now() + ms; !done(); await delay(50))
    assert.ok(Date.now() < end, `queue-watch smoke: timed out waiting for ${what}`);
}

async function main(binary: string): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), "ao-queue-watch-smoke-"));
  const dir = join(home, ".local/state/agent-orchestration/queue-watch");
  const server = createServer((request, response) => {
    const number = /\/pulls\/(\d+)$/u.exec(request.url ?? "")?.[1];
    response.writeHead(200, { "content-type": "application/json", etag: '"1"' });
    response.end(JSON.stringify(number === undefined ? PULLS : PULLS[Number(number) - 1]));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  const env = { HOME: home, PATH: "/usr/bin:/bin", GH_TOKEN: "smoke-token" };
  const local = { ...env, AO_QUEUE_WATCH_API: `http://127.0.0.1:${address.port}` };
  const orch = (args: string[], vars: Record<string, string>) =>
    spawnSync(binary, ["queue-watch", ...args], { env: vars, encoding: "utf8", timeout: 60_000 });
  const add = (pr: string) => {
    const done = orch(
      ["add", pr, "--repo", "o/r", "--head", HEAD, "--thread", "smoke", "--label", "land"],
      env,
    );
    assert.equal(done.status, 0, done.stderr);
  };
  const health = (): string => {
    const path = join(dir, "health.json");
    return existsSync(path) ? readFileSync(path, "utf8") : "";
  };
  try {
    // The real endpoint rejects the made-up token, which takes a verified TLS connection.
    add("1");
    orch(["serve", "--once"], env);
    assert.match(health(), /HTTP 401\b/u, "no TLS answer from api.github.com");

    const child = spawn(binary, ["queue-watch", "serve", "--interval", "120"], {
      env: local,
      stdio: "ignore",
    });
    const exit = new Promise<number | null>((done) => child.on("close", done));
    try {
      await until("the first check", () => health().includes('"consecutiveErrors":0'));
      const second = orch(["serve", "--once"], local);
      assert.match(second.stderr, /already runs as pid/u);
      // Far inside the 120 s interval, so only the folder watch can be what noticed it.
      add("2");
      const outbox = join(dir, "outbox");
      await until("the notice of #2", () => existsSync(outbox) && readdirSync(outbox).length === 1);
      assert.deepEqual(readdirSync(join(dir, "watches")), ["o__r__1.json"]);
      child.kill("SIGTERM");
      assert.equal(await exit, 0);
      assert.match(health(), /"stopped":true/u);
      assert.ok(!existsSync(join(dir, "watch.lock")));
    } finally {
      child.kill("SIGKILL");
    }
  } finally {
    server.close();
    rmSync(home, { recursive: true, force: true });
  }
  console.log("queue-watch smoke: passed");
}

const binary = process.argv[2];
assert.ok(binary !== undefined, "usage: queue-watch-smoke.ts <binary>");
await main(resolve(binary));
