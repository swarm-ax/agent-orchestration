// Re-runnable orchd acceptance bench (#621) on an isolated temporary HOME; it never opens the
// real ledger or assets. Run from engine/:
//   node tooling/daemon-perf-bench.ts [--rounds N] [--uds-only] [--check]
// --check exits non-zero when a measured metric misses its limit and names each miss.
// /proc metrics (RssAnon) are Linux-only and report "n/a" elsewhere.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import {
  closeSync,
  fstatSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { Agent, request } from "node:http";
import { createConnection, type Socket } from "node:net";
import type { TestContext } from "node:test";

import { lineReader } from "../src/daemon-frames.ts";
import { interpreter } from "../src/daemon-path.ts";
import { client, isolate, mutation, query } from "./daemon-fixture.ts";

// The query AC measures one persistent socket after daemon.hello; a fresh connection pays
// connect + hello on every call and is reported separately.
const udsP50LimitMs = 0.5;
// Durable 128-writer burst, judged three ways in the same run:
// 1. raw burst: informative only, because each `log` write still runs serially in Python;
// 2. daemon overhead = burst - the same 128 writes sent straight to one durable Python worker
//    as one group (128 x T_worker), gated at max(150 ms, k x the host's append + fsync(file)
//    + fsync(directory) p50). k = 10 allows the 25 ms window, two group barriers and headroom;
// 3. burst <= 3 x that worker series.
// The absolute 150 ms raw burst is re-run once `log` writes natively in TS (#617 Slice C2).
const burstFloorMs = 150;
const burstFsyncFactor = 10;
const burstSeriesFactor = 3;
// The RssAnon AC applies to the orchd process; its Python workers are separate processes.
const rssAnonLimitMb = 64;
const httpSessions = 300;

const check = process.argv.includes("--check");
const udsOnly = process.argv.includes("--uds-only");
const roundsArg = process.argv.indexOf("--rounds");
const rounds = roundsArg > 0 ? Number(process.argv[roundsArg + 1]) : 5;

/** A gate passes only on a finite value: NaN or a missing sample is a miss, never a pass. */
const within = (value: number, limit: number) => Number.isFinite(value) && value <= limit;

export function overheadLimitMs(fsyncPairMs: number): number {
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
/** The caller umask, read the same way as daemon-client.ts: /proc on Linux, else a probe. */
function callerUmask(dir: string): number {
  if (process.platform === "linux") {
    const mask = readFileSync("/proc/self/status", "utf8").split("Umask:")[1]?.split("\n")[0];
    if (mask !== undefined) return Number.parseInt(mask.trim(), 8);
  }
  const probe = dir + "/umask-probe";
  const fd = openSync(probe, "wx", 0o777);
  try {
    unlinkSync(probe);
    return 0o777 ^ (fstatSync(fd).mode & 0o777);
  } finally {
    closeSync(fd);
  }
}
const callerContext = (dir: string) => ({ env: process.env, umask: callerUmask(dir) });
function hello(copy: Copy, dir: string): string {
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
    context: callerContext(dir),
    assets: process.env.AGENT_ORCHESTRATION_ASSETS,
  });
}

async function udsLatency(copy: Copy, dir: string, samples = 2000) {
  const socket = new LineSocket(copy.socketPath());
  try {
    assert.match(await socket.call(hello(copy, dir)), /"engine_id"/u);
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

function write(dir: string, round: number, index: number, tag = "burst"): string {
  return mutation(dir + "/ledger")
    .replace("test-write", `${tag}-${round}-${index}`)
    .replace("sample", `${tag}-row-${round}-${index}`);
}

// daemon-client.ts gives a caller 5 s (deadlineMs) before it falls back to direct dispatch and
// returns undefined. 128 connections each waiting on a durable group commit take ~2.8 s on an idle
// CI runner and ~3.9 s on an idle 32-core host, so a loaded shard crosses 5 s and every writer
// reports `undefined` at once. The burst measures commit correctness, so it waits longer and names
// why a writer got no reply; latency stays bounded by the bench's own --check limits.
const burstWaitMs = 60_000;

/** One round of 128 concurrent keyed writers, each on its own connection; every one must commit. */
export async function burst(dir: string, copy: Copy, round: number): Promise<number> {
  const batch = Array.from({ length: 128 }, (_, i) => write(dir, round, i));
  const socketErrors = new Set<string>();
  const connect = (path: string): Socket => {
    const socket = createConnection(path);
    socket.once("error", (error: NodeJS.ErrnoException) =>
      socketErrors.add(error.code ?? error.message),
    );
    return socket;
  };
  const start = performance.now();
  const replies = await Promise.all(batch.map((raw) => copy.remote(raw, connect, burstWaitMs)));
  const elapsed = performance.now() - start;
  const failed = replies.filter((reply) => reply?.includes('"status":0') !== true);
  const cause =
    socketErrors.size > 0
      ? `socket errors: ${[...socketErrors].join(", ")}`
      : elapsed >= burstWaitMs
        ? `no reply within ${burstWaitMs} ms`
        : "closed or invalid reply";
  assert.equal(
    failed.length,
    0,
    `${failed.length} writers failed after ${elapsed.toFixed(0)} ms (${cause}): ${String(failed[0])}`,
  );
  return elapsed;
}

/** One durable Python worker like orchd's, fed each round's 128 writes as one group frame. */
function directWorker(dir: string) {
  const child = spawn(
    interpreter()?.path ?? "python3",
    ["-I", dir + "/engine/bridge.py", "--serve", "--durable"],
    {
      stdio: ["pipe", "pipe", "inherit"],
    },
  );
  child.stdin.on("error", () => child.kill());
  const closed = once(child, "close");
  const replies = lineReader(child.stdout);
  const context = JSON.stringify({ ...callerContext(dir), cwd: process.cwd() });
  return {
    async group(round: number): Promise<number> {
      const frames = Array.from(
        { length: 128 },
        (_, i) => context + "\t" + write(dir, round, i, "worker"),
      );
      const start = performance.now();
      child.stdin.write("128\t" + frames.join("\n") + "\n");
      const lines = await Promise.all(frames.map(() => replies.next()));
      const elapsed = performance.now() - start;
      assert.ok(
        lines.every((line) => line?.includes('"status":0') === true),
        "worker write failed",
      );
      return elapsed;
    },
    /** Wait for the worker to exit before the cleanups remove its directory. */
    async close() {
      child.stdin.end();
      const timer = setTimeout(() => child.kill("SIGKILL"), 10000);
      try {
        await closed;
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

async function bursts(dir: string, copy: Copy) {
  assert.ok((await copy.remote(write(dir, -1, 0)))?.includes('"status":0') === true);
  const worker = directWorker(dir);
  const raw: number[] = [];
  const series: number[] = [];
  try {
    await worker.group(-1);
    for (let round = 0; round < rounds; round++) {
      // Alternate the order so neither side always sees the longer ledger.
      if (round % 2 === 1) series.push(await worker.group(round));
      raw.push(await burst(dir, copy, round));
      if (round % 2 === 0) series.push(await worker.group(round));
    }
  } finally {
    await worker.close();
  }
  const rows = readFileSync(dir + "/ledger", "utf8")
    .trim()
    .split("\n");
  const refs = new Set(rows.map((row) => (JSON.parse(row) as { ref: string }).ref));
  assert.equal(rows.length, refs.size, "duplicate ledger rows");
  // One warm-up write and one warm-up worker group, then two sets of 128 per round.
  assert.equal(rows.length, 1 + 128 * (2 * rounds + 1));
  return { raw, series, overhead: raw.map((ms, i) => ms - (series[i] ?? 0)) };
}

function rssAnonMb(pid: number): number | undefined {
  if (process.platform !== "linux") return undefined;
  const line = readFileSync(`/proc/${pid}/status`, "utf8")
    .split("\n")
    .find((entry) => entry.startsWith("RssAnon:"));
  const kb = Number(line?.split(/\s+/u)[1]);
  return line === undefined || !Number.isFinite(kb) ? undefined : kb / 1024;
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
  const uds = await udsLatency(copy, dir);
  const misses = within(uds.persistent.p50, udsP50LimitMs) ? [] : ["uds_persistent_p50"];
  if (udsOnly) {
    console.log(JSON.stringify({ uds_persistent_ms: fixed(uds.persistent), misses }));
    return misses;
  }
  const http = await httpRss(copy.runtimePath(copy.socketPath()), pid);
  const fsyncPair = hostFsyncPairMs(dir);
  const { raw, series, overhead } = await bursts(dir, copy);
  const limit = overheadLimitMs(fsyncPair);
  const median = (values: number[]) => percentiles(values).p50;
  const ratio = median(raw) / median(series);
  if (!within(median(overhead), limit)) misses.push("burst_daemon_overhead");
  if (!within(ratio, burstSeriesFactor)) misses.push("burst_series_ratio");
  if (http.after !== undefined && http.after > rssAnonLimitMb) misses.push("orchd_rss_anon");
  const mb = (value: number | undefined) => (value === undefined ? "n/a" : round3(value));
  const report = {
    node: process.version,
    uds_persistent_ms: fixed(uds.persistent),
    uds_fresh_connection_with_hello_ms: fixed(uds.fresh),
    uds_p50_limit_ms: udsP50LimitMs,
    host_fsync_pair_p50_ms: round3(fsyncPair),
    burst_raw_ms: { rounds: raw.map(round3), median: round3(median(raw)), gated: false },
    worker_series_128_ms: { rounds: series.map(round3), median: round3(median(series)) },
    burst_daemon_overhead_ms: {
      rounds: overhead.map(round3),
      median: round3(median(overhead)),
      limit: round3(limit),
      rule: `burst - worker series <= max(${burstFloorMs} ms, ${burstFsyncFactor} x host fsync pair p50)`,
    },
    burst_series_ratio: { value: round3(ratio), limit: burstSeriesFactor },
    burst_absolute_note:
      "the absolute 150 ms raw burst is re-run once log writes natively in TS (#617 Slice C2)",
    http_sessions_open: http.sessions,
    orchd_rss_anon_mb: { idle: mb(http.before), sessions: mb(http.after) },
    rss_anon_scope: "orchd process only; its Python workers are separate processes",
    misses,
  };
  console.log(JSON.stringify(report, null, 2));
  return misses;
}

/** Run every cleanup even when one throws, then rethrow the first failure. */
async function runAll(cleanups: (() => unknown)[]) {
  let first: { error: unknown } | undefined;
  for (const fn of cleanups) {
    try {
      await fn();
    } catch (error) {
      first ??= { error };
    }
  }
  if (first !== undefined) throw first.error;
}

async function main() {
  if (!Number.isInteger(rounds) || rounds < 1)
    throw new Error("Invalid --rounds; action: pass --rounds with a whole number of at least 1");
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
    await runAll(cleanups.toReversed());
  }
  if (check && misses.length > 0) {
    console.error(`Missed limits: ${misses.join(", ")}; action: see the report above`);
    process.exitCode = 1;
  }
}

if (import.meta.main) await main();
