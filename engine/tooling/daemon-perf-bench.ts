// Re-runnable orchd acceptance bench (#621) on an isolated temporary HOME; it never opens the
// real ledger or assets. Run from engine/:
//   node tooling/daemon-perf-bench.ts [--rounds N] [--uds-only] [--check]
// --check exits non-zero when a measured metric misses its limit and names each miss.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { Agent, request } from "node:http";
import { createConnection, type Socket } from "node:net";
import process from "node:process";
import type { TestContext } from "node:test";

import { interpreter } from "../src/daemon-path.ts";
import { client, isolate, mutation, query } from "./daemon-fixture.ts";

// The query AC measures one persistent socket after daemon.hello; a fresh connection pays
// connect + hello on every call and is reported separately.
const udsP50LimitMs = 0.5;
// "Calibrated to host fsync": limit = max(150 ms, k x the host's append + fsync(file) +
// fsync(directory) p50). k = 10 allows the 25 ms window, two group barriers and headroom, so
// the floor only rises on devices where one durable commit costs more than 15 ms.
const burstFloorMs = 150;
const burstFsyncFactor = 10;
// The RssAnon AC applies to the orchd process; its Python workers are separate processes.
const rssAnonLimitMb = 64;
const httpSessions = 300;

const check = process.argv.includes("--check");
const udsOnly = process.argv.includes("--uds-only");
const roundsArg = process.argv.indexOf("--rounds");
const rounds = roundsArg > 0 ? Number(process.argv[roundsArg + 1]) : 5;

export function burstLimitMs(fsyncPairMs: number): number {
  return Math.max(burstFloorMs, burstFsyncFactor * fsyncPairMs);
}

function percentiles(values: number[]) {
  const sorted = values.toSorted((a, b) => a - b);
  const at = (p: number) => sorted[Math.max(0, Math.ceil(sorted.length * p) - 1)] ?? 0;
  return { p50: at(0.5), p95: at(0.95), p99: at(0.99) };
}
const round3 = (value: number) => Math.round(value * 1000) / 1000;
const fixed = (stats: Record<string, number>) =>
  Object.fromEntries(Object.entries(stats).map(([key, value]) => [key, round3(value)]));

export function hostFsyncPairMs(dir: string, samples = 31): number {
  const file = openSync(dir + "/fsync-probe", "a");
  const folder = openSync(dir, "r");
  const times: number[] = [];
  try {
    for (let i = 0; i < samples + 3; i++) {
      const start = performance.now();
      writeSync(file, "x\n");
      fsyncSync(file);
      fsyncSync(folder);
      if (i >= 3) times.push(performance.now() - start);
    }
  } finally {
    closeSync(file);
    closeSync(folder);
  }
  return percentiles(times).p50;
}

class LineSocket {
  readonly socket: Socket;
  #buffer = "";
  #waiters: ((line: string) => void)[] = [];
  constructor(path: string) {
    this.socket = createConnection(path);
    this.socket.setEncoding("utf8");
    this.socket.on("data", (chunk: string) => {
      this.#buffer += chunk;
      let end = this.#buffer.indexOf("\n");
      while (end >= 0) {
        const line = this.#buffer.slice(0, end);
        this.#buffer = this.#buffer.slice(end + 1);
        this.#waiters.shift()?.(line);
        end = this.#buffer.indexOf("\n");
      }
    });
  }
  call(line: string): Promise<string> {
    return new Promise((resolve) => {
      this.#waiters.push(resolve);
      this.socket.write(line + "\n");
    });
  }
}

type Copy = Awaited<ReturnType<typeof client>>;
function hello(copy: Copy): string {
  const mask = readFileSync("/proc/self/status", "utf8").split("Umask:")[1]?.split("\n")[0];
  return JSON.stringify({
    jsonrpc: "2.0",
    id: 0,
    method: "daemon.hello",
    engine_version: copy.engineVersion,
    engine_id: copy.engineId,
    scripts_id: copy.scriptsId,
    engine_root: copy.engineRoot,
    cwd: process.cwd(),
    python: interpreter()?.id,
    context: { env: process.env, umask: mask === undefined ? 0o022 : Number.parseInt(mask, 8) },
    assets: process.env.AGENT_ORCHESTRATION_ASSETS,
  });
}

async function udsLatency(copy: Copy, samples = 2000) {
  const socket = new LineSocket(copy.socketPath());
  try {
    assert.match(await socket.call(hello(copy)), /"engine_id"/u);
    const raw = query(1);
    const expected = await socket.call(raw);
    assert.match(expected, /"result"/u);
    for (let i = 0; i < 200; i++) await socket.call(raw);
    const times: number[] = [];
    for (let i = 0; i < samples; i++) {
      const start = performance.now();
      const reply = await socket.call(raw);
      times.push(performance.now() - start);
      assert.equal(reply, expected, "UDS reply changed between identical queries");
    }
    const fresh: number[] = [];
    for (let i = 0; i < 200; i++) {
      const start = performance.now();
      assert.equal(await copy.remote(raw), expected + "\n");
      fresh.push(performance.now() - start);
    }
    return { persistent: percentiles(times), fresh: percentiles(fresh) };
  } finally {
    socket.socket.destroy();
  }
}

function write(dir: string, round: number, index: number): string {
  return mutation(dir + "/ledger")
    .replace("test-write", `burst-${round}-${index}`)
    .replace("sample", `row-${round}-${index}`);
}

/** One round of 128 concurrent keyed writers, each on its own connection; every one must commit. */
export async function burst(dir: string, copy: Copy, round: number): Promise<number> {
  const batch = Array.from({ length: 128 }, (_, i) => write(dir, round, i));
  const start = performance.now();
  const replies = await Promise.all(batch.map((raw) => copy.remote(raw)));
  const elapsed = performance.now() - start;
  const failed = replies.filter((reply) => reply?.includes('"status":0') !== true);
  assert.equal(failed.length, 0, `${failed.length} writers failed: ${String(failed[0])}`);
  return elapsed;
}

async function bursts(dir: string, copy: Copy) {
  assert.ok((await copy.remote(write(dir, -1, 0)))?.includes('"status":0') === true);
  const times: number[] = [];
  for (let round = 0; round < rounds; round++) times.push(await burst(dir, copy, round));
  const rows = readFileSync(dir + "/ledger", "utf8")
    .trim()
    .split("\n");
  const refs = new Set(rows.map((row) => (JSON.parse(row) as { ref: string }).ref));
  assert.equal(rows.length, refs.size, "duplicate ledger rows");
  assert.equal(rows.length, 1 + 128 * rounds);
  return times;
}

function rssAnonMb(pid: number): number {
  const line = readFileSync(`/proc/${pid}/status`, "utf8")
    .split("\n")
    .find((entry) => entry.startsWith("RssAnon:"));
  return Number(line?.split(/\s+/u)[1] ?? Number.NaN) / 1024;
}

/** Hold `httpSessions` keep-alive sessions open, each after one served query. */
async function httpRss(runtime: string, pid: number) {
  const data = JSON.parse(readFileSync(runtime, "utf8")) as { http_url: string; token: string };
  const agent = new Agent({
    keepAlive: true,
    maxSockets: httpSessions,
    maxFreeSockets: httpSessions,
  });
  const before = rssAnonMb(pid);
  try {
    const statuses = await Promise.all(
      Array.from(
        { length: httpSessions },
        (_, i) =>
          new Promise<number | undefined>((resolve, reject) => {
            const req = request(
              data.http_url,
              {
                agent,
                method: "POST",
                path: "/mcp",
                headers: { Authorization: "Bearer " + data.token },
              },
              (res) => {
                res.resume().on("end", () => resolve(res.statusCode));
              },
            );
            req.on("error", reject);
            req.end(query(i + 1));
          }),
      ),
    );
    assert.ok(statuses.every((status) => status === 200));
    const open = Object.values(agent.freeSockets).flat().length;
    return { sessions: open, before: before, after: rssAnonMb(pid) };
  } finally {
    agent.destroy();
  }
}

async function run(dir: string, pid: number) {
  const copy = await client(dir);
  // Callers write from a repository. A fresh one keeps the git cost equal across hosts.
  mkdirSync(dir + "/repo");
  execFileSync("git", ["init", "-q", dir + "/repo"]);
  process.chdir(dir + "/repo");
  const uds = await udsLatency(copy);
  const misses = uds.persistent.p50 <= udsP50LimitMs ? [] : ["uds_persistent_p50"];
  if (udsOnly) {
    console.log(JSON.stringify({ uds_persistent_ms: fixed(uds.persistent), misses }));
    return misses;
  }
  const http = await httpRss(copy.runtimePath(copy.socketPath()), pid);
  const fsyncPair = hostFsyncPairMs(dir);
  const times = await bursts(dir, copy);
  const limit = burstLimitMs(fsyncPair);
  const median = percentiles(times).p50;
  if (median > limit) misses.push("burst_median");
  if (http.after > rssAnonLimitMb) misses.push("orchd_rss_anon");
  const report = {
    node: process.version,
    uds_persistent_ms: fixed(uds.persistent),
    uds_fresh_connection_with_hello_ms: fixed(uds.fresh),
    uds_p50_limit_ms: udsP50LimitMs,
    host_fsync_pair_p50_ms: round3(fsyncPair),
    burst_128_writers_ms: times.map(round3),
    burst_median_ms: round3(median),
    burst_limit_ms: round3(limit),
    burst_limit_rule: `max(${burstFloorMs} ms, ${burstFsyncFactor} x host fsync pair p50)`,
    http_sessions_open: http.sessions,
    orchd_rss_anon_mb: { idle: round3(http.before), sessions: round3(http.after) },
    rss_anon_scope: "orchd process only; its Python workers are separate processes",
    misses,
  };
  console.log(JSON.stringify(report, null, 2));
  return misses;
}

async function main() {
  const cleanups: (() => unknown)[] = [];
  const context = { after: (fn: () => unknown) => cleanups.push(fn) } as unknown as TestContext;
  const origin = process.cwd();
  let misses: string[] = [];
  try {
    const { dir, start } = isolate(context);
    writeFileSync(
      dir + "/assets.yaml",
      "preferences:\n  daemon:\n    mode: on\n    group_commit_ms: 25\n    durability: on\n",
    );
    const daemon = start("600", "0");
    await once(daemon.stdout, "data", { signal: AbortSignal.timeout(20000) });
    try {
      misses = await run(dir, daemon.pid ?? 0);
    } catch (error) {
      console.error("orchd stderr:", daemon.errors.slice(-2000));
      throw error;
    }
  } finally {
    process.chdir(origin);
    for (const fn of cleanups.toReversed()) await fn();
  }
  if (check && misses.length > 0) {
    console.error(`Missed limits: ${misses.join(", ")}; action: see the report above`);
    process.exitCode = 1;
  }
}

if (import.meta.main) await main();
