import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { pythonRegex } from "../parity/regex.ts";
import { runQueueWatch } from "./cli.ts";
import { healthProblem, stateDir, type Health } from "./store.ts";

const HEAD = "a".repeat(40);
const OTHER = "b".repeat(40);
const pull = (number: number, over: object = {}) => ({
  number,
  state: "open",
  merged_at: null,
  html_url: `https://github.com/o/r/pull/${number}`,
  head: { sha: HEAD },
  labels: [{ name: "Land" }],
  ...over,
});

/** A loopback GitHub: `open` is the list, `single` what a direct read of one number answers. */
async function fixture(t: TestContext, open: object[], single: Record<number, object> = {}) {
  const home = mkdtempSync(join(tmpdir(), "ao-queue-watch-"));
  const reads: string[] = [];
  let status = 200;
  const server = createServer((request, response) => {
    const url = request.url ?? "";
    reads.push(url);
    assert.equal(request.headers.authorization, "Bearer test-token");
    const number = pythonRegex("/pulls/([0-9]+)$").exec(url)?.[1];
    const body = number === undefined ? open : single[Number(number)];
    response.writeHead(body === undefined ? 404 : status, { etag: '"1"' });
    response.end(JSON.stringify(body ?? {}));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  t.after(() => {
    server.close();
    rmSync(home, { recursive: true, force: true });
  });
  const env = {
    HOME: home,
    GH_TOKEN: "test-token",
    AO_QUEUE_WATCH_API: `http://127.0.0.1:${address.port}`,
  };
  const dir = stateDir(env) ?? "";
  const lines: string[] = [];
  t.mock.method(console, "log", (line: string) => void lines.push(line));
  t.mock.method(console, "error", (line: string) => void lines.push(line));
  const run = (...args: string[]) => runQueueWatch(args, env);
  const add = async (pr: number, ...extra: string[]) =>
    assert.equal(
      await run("add", String(pr), "--repo", "o/r", "--thread", "t1", "--label", "land", ...extra),
      0,
    );
  const names = (folder: string) =>
    existsSync(join(dir, folder)) ? readdirSync(join(dir, folder)).toSorted() : [];
  const health = () => JSON.parse(readFileSync(join(dir, "health.json"), "utf8")) as Health;
  const fail = (code: number) => (status = code);
  return { dir, run, add, names, health, lines, reads, fail };
}

void test("one check keeps the queued, drops the merged and records every departure", async (t) => {
  const f = await fixture(t, [pull(1), pull(2, { labels: [] })], {
    2: pull(2, { labels: [] }),
    3: pull(3, { state: "closed", merged: true }),
    4: pull(4, { state: "closed" }),
    5: pull(5, { head: { sha: OTHER } }),
    7: pull(7),
  });
  for (const pr of [1, 2, 3, 4, 5, 6, 7]) await f.add(pr, "--head", HEAD);
  assert.equal(await f.run("serve", "--once"), 0);
  // #7 is absent from the list (a second page) but still queued; #6 does not exist.
  assert.deepEqual(f.names("watches"), ["o__r__1.json", "o__r__7.json"]);
  assert.deepEqual(
    f.names("outbox").map((name) => {
      const notice = JSON.parse(readFileSync(join(f.dir, "outbox", name), "utf8")) as object;
      return Object.values(notice).slice(1, 5).join(" ");
    }),
    [`2 ${HEAD} t1 dequeued`, `4 ${HEAD} t1 closed`, `5 ${HEAD} t1 head-changed`],
  );
  assert.equal(f.health().consecutiveErrors, 0);
  assert.equal(f.health().stopped, true);
  assert.equal(existsSync(join(f.dir, "watch.lock")), false);
});

void test("a watch without a head adopts the current one; no watches means no requests", async (t) => {
  const f = await fixture(t, [pull(1)]);
  assert.equal(await f.run("serve", "--once"), 0);
  assert.deepEqual(f.reads, []);
  await f.add(1);
  assert.equal(await f.run("serve", "--once"), 0);
  assert.ok(readFileSync(join(f.dir, "watches/o__r__1.json"), "utf8").includes(HEAD));
  assert.deepEqual(f.reads, ["/repos/o/r/pulls?state=open&per_page=100"]);
});

void test("a failing API keeps every watch and says so; a live lock refuses a second run", async (t) => {
  const f = await fixture(t, [pull(1)]);
  await f.add(1, "--head", HEAD);
  f.fail(500);
  assert.equal(await f.run("serve", "--once"), 1);
  assert.match(f.health().lastError, pythonRegex("^o/r: HTTP 500 "));
  assert.deepEqual(f.names("watches"), ["o__r__1.json"]);
  writeFileSync(join(f.dir, "watch.lock"), String(process.ppid));
  assert.equal(await f.run("serve", "--once"), 2);
  assert.match(
    f.lines.at(-1) ?? "",
    pythonRegex("already runs as pid .*action: orch queue-watch status"),
  );
  writeFileSync(join(f.dir, "watch.lock"), "999999999");
  f.fail(200);
  assert.equal(await f.run("serve", "--once"), 0);
});

void test("status reports the service and keeps the manual wait until it runs", async (t) => {
  const f = await fixture(t, []);
  await f.add(1, "--head", HEAD);
  assert.equal(await f.run("status"), 0);
  assert.ok(f.lines.includes("queue-watch: not running"));
  assert.ok(f.lines.includes(`#1 o/r head=${HEAD} thread=t1`));
  assert.match(f.lines.at(-1) ?? "", pythonRegex("^action: keep watching with cli\\.ts wait"));
  assert.equal(await f.run("remove", "1", "--repo", "o/r"), 0);
  assert.deepEqual(f.names("watches"), []);
});

void test("usage errors exit 2 and name what to pass", async (t) => {
  const f = await fixture(t, []);
  assert.equal(await f.run("add", "1"), 2);
  assert.equal(await f.run("add", "1", "--repo", "o/r"), 2);
  assert.match(f.lines.at(-1) ?? "", pythonRegex("action: pass --thread <id>"));
  assert.equal(await f.run("serve", "--interval", "1"), 2);
});

void test("only a service that should be running and is not working is a problem", () => {
  const now = Date.parse("2026-01-01T01:00:00Z");
  const health = {
    pid: 1,
    lastOkAt: "2026-01-01T00:59:00Z",
    activeWatches: 0,
    consecutiveErrors: 0,
    lastError: "",
    stopped: false,
  };
  assert.equal(healthProblem(undefined, now), undefined);
  assert.equal(healthProblem(health, now), undefined);
  assert.equal(
    healthProblem({ ...health, lastOkAt: "2026-01-01T00:00:00Z", stopped: true }, now),
    undefined,
  );
  assert.match(
    healthProblem({ ...health, lastOkAt: "2026-01-01T00:00:00Z" }, now) ?? "",
    pythonRegex("since"),
  );
  assert.match(
    healthProblem({ ...health, consecutiveErrors: 3, lastError: "x" }, now) ?? "",
    pythonRegex("x"),
  );
});
