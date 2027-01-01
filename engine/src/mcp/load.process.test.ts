import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { Agent, request, type ClientRequest } from "node:http";
import process from "node:process";
import test from "node:test";

import { isolate, mutation } from "../../tooling/daemon-fixture.ts";
import { PROCESS_HANG_TIMEOUT_MS } from "../../tooling/process-timeout.fixture.ts";
import { remote, runtimePath, socketPath } from "../daemon-checkout.ts";

// #624 load profile for the daemon's MCP HTTP route, as redefined for PR 2c:
// - Latency: with 1,000 listen streams open, 300 tools/call requests run through a window of 8
//   in flight; the best round's call p95 must stay at or under 2 ms on a local host. CI runners
//   (process.env.CI set) share few CPUs with the rest of the suite: one 4-CPU run beside the MCP
//   suite measured a best-of-5 p95 of 3.88 ms while the others stayed at 1.7 to 1.9 ms. Merge
//   queue runs on a busier host measured best-of-5 p95 of 10.7 and 11.4 ms with every round's p50
//   at 5 to 6.5 ms (about 3x the quiet-host figure), so CI asserts 20 ms instead: still an order
//   of magnitude above the local budget, so a per-call cost that grows with the 1,000 streams
//   (the regression this test guards) fails it, and every round's p50 and p95 stay printed. A burst of 300 simultaneous calls is printed, not asserted: one event
//   loop serves them in turn, so its latency percentiles are queueing delay, not per-call cost.
// - Liveness: outside the timed rounds, once before the first and once after the last, one real
//   ledger write must reach all 1,000 streams as a notification, so open sockets with no live
//   subscription behind them cannot pass.
// - Memory: the daemon's RssAnon increase from 1,000 listeners plus the measured calls, over the
//   warmed-up baseline, must stay at or under 40 MiB. With default V8 flags, Node 26 can
//   opportunistically double new_space from 32 MB to 64 MB during the 300-call burst and keep
//   those pages committed in RssAnon even after a full mark-compact drops live heapUsed back to
//   ~29-32 MB. The test caps the daemon's semi-space at 16 MB (2 x 16 = 32 MB total new_space)
//   and lowers the budget to 40 MiB (cap + ~30 MB live heap + noise): normal capped runs stayed
//   at ~15.8-26.6 MiB, leaving >= 13.4 MiB headroom, while a one-shot 30 MiB leak hits
//   ~46.9-49.9 MiB and fails. The absolute 64 MB in #624 cannot be met by a Node daemon: Node,
//   type stripping and JIT already take about 56 MB before any listener. The absolute figure
//   belongs to the native build (W3-02); both values are printed.
const listeners = 1000;
const calls = 300;
const window = 8;
const localP95Ms = 2;
const ciP95Ms = 20;
const maxP95Ms = (process.env.CI ?? "") === "" ? localP95Ms : ciP95Ms;
const maxRssAnonIncreaseMb = 40;
const maxSemiSpaceMb = 16;
// The test process holds every stream plus a full burst of sockets, and the daemon as many.
const minOpenFiles = 2500;
// CI hosts are noisy: warm the route first, then measure several rounds and judge the best
// round's p95, so one scheduler stall does not fail the run. Every round is printed.
const warmups = 3;
const rounds = 5;
// Listen streams open in batches so the burst stays under the listen backlog.
const openBatch = 100;
// No single request may hold the test past this; a stalled one fails with its own message.
const requestDeadlineMs = 5000;
const version = "2026-07-28";
const meta = { "io.modelcontextprotocol/protocolVersion": version };

interface Runtime {
  pid: number;
  http_url: string;
  token: string;
}

interface Spread {
  p50: number;
  p95: number;
}

interface Stream {
  req: ClientRequest;
  ended: boolean;
  // notifications/resources/updated frames received after the acknowledgement.
  updates: number;
}

function headers(data: Runtime, method: string, name?: string): Record<string, string> {
  const fields: Record<string, string> = {
    "Content-Type": "application/json",
    Authorization: "Bearer " + data.token,
    "Mcp-Method": method,
    "MCP-Protocol-Version": version,
  };
  if (name !== undefined) fields["Mcp-Name"] = name;
  return fields;
}

const ackMethod = '"method":"notifications/subscriptions/acknowledged"';
const updateMethod = '"method":"notifications/resources/updated"';
// A control event must reach every stream within this, or the test names how many it missed.
const controlDeadlineMs = 5000;

// Opens one listen stream and resolves once a complete acknowledgement frame arrives. The stream
// is registered first, so cleanup reaches it, and it is marked ended on any end, close or error.
function listen(data: Runtime, agent: Agent, index: number, open: Stream[]): Promise<void> {
  const uris = [`orch://leases/repo-${index}`, "orch://fleet/exceptions"];
  const body = JSON.stringify({
    jsonrpc: "2.0",
    id: index,
    method: "subscriptions/listen",
    params: { _meta: meta, notifications: { resourceSubscriptions: uris } },
  });
  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (why: string) => {
      stream.ended = true;
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      reject(new Error(`listen ${index}: ${why}`));
      req.destroy();
    };
    const req = request(
      data.http_url,
      { method: "POST", headers: headers(data, "subscriptions/listen"), agent },
      (res) => {
        if (res.statusCode !== 200) fail(`status ${res.statusCode}`);
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          const frames = (text + chunk).split("\n\n");
          text = frames.pop() ?? "";
          for (const frame of frames) {
            if (frame.includes(updateMethod)) stream.updates++;
            if (settled || !frame.includes(ackMethod)) continue;
            settled = true;
            clearTimeout(deadline);
            resolve();
          }
        });
        res.once("end", () => fail("the stream ended"));
        res.once("close", () => fail("the stream closed"));
        res.once("error", (error) => fail(error.message));
      },
    );
    const stream: Stream = { req, ended: false, updates: 0 };
    open.push(stream);
    const deadline = setTimeout(
      () => fail(`no acknowledgement within ${requestDeadlineMs} ms`),
      requestDeadlineMs,
    );
    req.once("error", (error) => fail(error.message));
    req.once("close", () => {
      stream.ended = true;
    });
    req.end(body);
  });
}

// A read-only op the daemon answers in TypeScript, so the timing covers the MCP route and not
// a Python child.
const callBody = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "tools/call",
  params: { _meta: meta, name: "orch_query", arguments: { op: "guide", topic: "quota-errors" } },
});

// One tools/call; resolves with its latency in milliseconds, request start to body end.
function call(data: Runtime, agent: Agent): Promise<number> {
  const started = performance.now();
  return new Promise((resolve, reject) => {
    const req = request(
      data.http_url,
      {
        method: "POST",
        headers: headers(data, "tools/call", "orch_query"),
        agent,
        signal: AbortSignal.timeout(requestDeadlineMs),
      },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          text += chunk;
        });
        res.once("error", reject);
        res.once("end", () => {
          if (res.statusCode === 200 && text.includes('"status":0'))
            resolve(performance.now() - started);
          else reject(new Error(`call: ${res.statusCode} ${text.slice(0, 200)}`));
        });
      },
    );
    req.once("error", reject);
    req.end(callBody);
  });
}

function spread(latencies: number[]): Spread {
  const sorted = latencies.toSorted((a, b) => a - b);
  const at = (fraction: number) =>
    sorted[Math.min(sorted.length - 1, Math.ceil(fraction * sorted.length) - 1)] ?? NaN;
  return { p50: at(0.5), p95: at(0.95) };
}

// All calls in flight at once.
async function burst(data: Runtime, agent: Agent): Promise<Spread> {
  return spread(await Promise.all(Array.from({ length: calls }, () => call(data, agent))));
}

// The calls through `window` workers, each issuing its next call when the last one answers.
async function windowed(data: Runtime, agent: Agent): Promise<Spread> {
  const latencies: number[] = [];
  let issued = 0;
  const worker = async () => {
    while (issued < calls) {
      issued++;
      latencies.push(await call(data, agent));
    }
  };
  await Promise.all(Array.from({ length: window }, worker));
  return spread(latencies);
}

// RssAnon in MB from /proc, or undefined where /proc is absent (macOS).
function rssAnonMb(pid: number): number | undefined {
  const path = `/proc/${pid}/status`;
  if (!existsSync(path)) return undefined;
  const line = readFileSync(path, "utf8")
    .split("\n")
    .find((row) => row.startsWith("RssAnon:"));
  const kb = Number(line?.slice("RssAnon:".length).trim().split(" ")[0]);
  return Number.isFinite(kb) ? kb / 1024 : undefined;
}

// This process's soft open-file limit from /proc, or undefined where /proc is absent.
function openFileLimit(): number | undefined {
  const path = "/proc/self/limits";
  if (!existsSync(path)) return undefined;
  const label = "Max open files";
  const line = readFileSync(path, "utf8")
    .split("\n")
    .find((row) => row.startsWith(label));
  const soft = line?.slice(label.length).trim().split(" ")[0];
  return soft === "unlimited" ? Infinity : Number(soft);
}

const fixed = (value: number | undefined): string =>
  value === undefined ? "n/a" : value.toFixed(3);
const best = (results: Spread[]): Spread =>
  results.reduce((low, next) => (next.p95 < low.p95 ? next : low));
const shown = (results: Spread[]) =>
  results.map((r) => ({ p50_ms: fixed(r.p50), p95_ms: fixed(r.p95) }));

function assertOpen(open: Stream[], when: string): void {
  const closed = open.filter((stream) => stream.ended).length;
  assert.equal(open.length, listeners, `${when}: ${open.length} of ${listeners} streams opened`);
  assert.equal(closed, 0, `${when}: ${closed} of ${listeners} listen streams closed`);
}

// Commits one real ledger write through the daemon socket and waits until every stream has an
// invalidation for it: orch://fleet/exceptions, which each stream follows, matches every write.
async function control(dir: string, open: Stream[], when: string): Promise<void> {
  const before = open.map((stream) => stream.updates);
  const write = JSON.parse(mutation(dir + "/ledger")) as { params: { argv: string[] } };
  write.params.argv = write.params.argv.map((arg) =>
    arg === "test-write" ? `load-control-${when.replaceAll(" ", "-")}` : arg,
  );
  const reply = await remote(JSON.stringify(write));
  assert.ok(reply?.includes('"status":0') === true, `${when}: control write failed: ${reply}`);
  const missing = () => open.filter((stream, index) => stream.updates <= (before[index] ?? 0));
  const deadline = performance.now() + controlDeadlineMs;
  while (missing().length > 0 && performance.now() < deadline)
    await new Promise((resolve) => setTimeout(resolve, 10));
  const count = missing().length;
  assert.equal(
    count,
    0,
    `${when}: ${count} of ${listeners} streams did not receive the control event within ${controlDeadlineMs} ms`,
  );
  assertOpen(open, `${when}, after the control event`);
}

async function openStreams(data: Runtime, agent: Agent, open: Stream[]): Promise<void> {
  for (let first = 0; first < listeners; first += openBatch)
    await Promise.all(
      Array.from({ length: openBatch }, (_, offset) => listen(data, agent, first + offset, open)),
    );
}

await test("1,000 listen streams plus 300 calls stay within the p95 and RssAnon budget", async (t) => {
  const limit = openFileLimit();
  if (limit !== undefined && limit < minOpenFiles) {
    console.log(
      `load test not run: the open-file soft limit is ${limit}, below ${minOpenFiles}; action: run ulimit -Sn 4096 in this shell (ulimit -Hn 4096 first if the hard limit is lower) and rerun`,
    );
    return;
  }
  // The checkout itself, not a copy: the copy leaves out references/, which the guide op reads.
  const { dir, start } = isolate(t, false);
  const streams = new Agent({ keepAlive: true, maxSockets: listeners });
  const callers = new Agent({ keepAlive: true, maxSockets: calls });
  const open: Stream[] = [];
  t.after(() => {
    for (const stream of open) stream.req.destroy();
    streams.destroy();
    callers.destroy();
  });
  const previousNodeOptions = process.env.NODE_OPTIONS;
  // Cap V8 young generation at 2 x 16 MB so burst-driven 32 -> 64 MB semi-space doubling does not
  // inflate RssAnon with ~32 MB of idle arena that V8 retains even after a full mark-compact.
  process.env.NODE_OPTIONS = [previousNodeOptions, `--max-semi-space-size=${maxSemiSpaceMb}`]
    .filter((option): option is string => option !== undefined && option !== "")
    .join(" ");
  let child: ReturnType<typeof start>;
  try {
    child = start("600", "0");
  } finally {
    if (previousNodeOptions === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = previousNodeOptions;
  }
  await once(child.stdout, "data", { signal: AbortSignal.timeout(PROCESS_HANG_TIMEOUT_MS) });
  const data = JSON.parse(readFileSync(runtimePath(socketPath()), "utf8")) as Runtime;
  for (let round = 0; round < warmups; round++) await burst(data, callers);
  const baseline = rssAnonMb(data.pid);
  await openStreams(data, streams, open);
  assertOpen(open, "before the first round");
  await control(dir, open, "before the first round");
  const measured: Spread[] = [];
  const bursts: Spread[] = [];
  for (let round = 0; round < rounds; round++) {
    measured.push(await windowed(data, callers));
    bursts.push(await burst(data, callers));
  }
  const loaded = rssAnonMb(data.pid);
  assertOpen(open, "after the last round");
  await control(dir, open, "after the last round");
  const increase = loaded === undefined || baseline === undefined ? undefined : loaded - baseline;
  const top = best(measured);
  console.log(
    JSON.stringify({
      listeners,
      calls,
      window,
      max_p95_ms: maxP95Ms,
      windowed_rounds: shown(measured),
      windowed_best_p50_ms: fixed(top.p50),
      windowed_best_p95_ms: fixed(top.p95),
      burst_rounds: shown(bursts),
      burst_best_p95_ms: fixed(best(bursts).p95),
      rss_anon_mb_baseline: fixed(baseline),
      rss_anon_mb_loaded: fixed(loaded),
      rss_anon_mb_increase: fixed(increase),
    }),
  );
  assert.ok(top.p95 <= maxP95Ms, `best-round call p95 ${fixed(top.p95)} ms > ${maxP95Ms} ms`);
  if (increase === undefined) {
    console.log("RssAnon assertion not run: /proc/<pid>/status is Linux-only");
    return;
  }
  assert.ok(
    increase <= maxRssAnonIncreaseMb,
    `RssAnon increase ${fixed(increase)} MB > ${maxRssAnonIncreaseMb} MB`,
  );
});
