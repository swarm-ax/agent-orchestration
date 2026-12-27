import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcessByStdio } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { cpus, tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable, Writable } from "node:stream";
import test from "node:test";

import { pythonRegex } from "../../parity/regex.ts";
import { runLedgerMutation, type LedgerMutationEnv } from "./entry.ts";

// The #601/#621 durable burst: 128 appends through the real handler, each with its own lock and
// fsync, measured once one after the other and once as 128 writer processes (each a fresh `node`
// that has already loaded the handler) released together by one byte on their stdin. The rows are
// verified exactly. Timing is reported, never asserted, unless LEDGER_BURST_BUDGET_MS is set;
// LEDGER_BURST_DURABLE=0 drops the fsync to show what it costs (a diagnostic only).
const WRITES = 128;
const durable = process.env.LEDGER_BURST_DURABLE !== "0";
const SEED = "m-1";
const argvFor = (index: number): string[] =>
  `--event select --repo burst --complexity standard --risk low --provider p --model m${index} --effort low --role reviewer --now 2026-01-01T00:00:00+00:00`.split(
    " ",
  );
type Done = { index: number; begin: string; end: string; handled: boolean };

function environment(dir: string): LedgerMutationEnv {
  const assetsPath = join(dir, "assets.yaml");
  return {
    cwd: dir,
    assetsPath,
    env: {
      PATH: process.env.PATH,
      HOME: dir,
      AGENT_ORCHESTRATION_ASSETS: assetsPath,
      AO_HOST_ID: "burst-host",
    },
    skillVersion: "0.0.0",
    durable,
  };
}

if (process.argv[2] === "writer") {
  const [, , , dir = "", index = "0"] = process.argv;
  process.stdout.write("ready\n");
  // Wait via the stream API so a non-blocking fd 0 (left by any transitive node:process import) cannot EAGAIN.
  await new Promise<void>((resolve) => {
    const done = () => {
      process.stdin.off("data", done);
      process.stdin.off("end", done);
      process.stdin.pause();
      process.stdin.unref();
      resolve();
    };
    process.stdin.once("data", done);
    process.stdin.once("end", done);
  });
  const begin = process.hrtime.bigint();
  const result = runLedgerMutation("log", argvFor(Number(index)), environment(dir));
  const end = process.hrtime.bigint();
  const done: Done = {
    index: Number(index),
    begin: String(begin),
    end: String(end),
    handled: result.status === "handled",
  };
  process.stdout.write(JSON.stringify(done) + "\n");
} else {
  const ms = (nanoseconds: bigint): number => Number(nanoseconds) / 1e6;
  const rank = (sorted: number[], quantile: number): number =>
    sorted[Math.min(sorted.length - 1, Math.ceil(quantile * sorted.length) - 1)] ?? 0;
  const summary = (latencies: number[], total: number) => {
    const sorted = latencies.toSorted((a, b) => a - b);
    const round = (value: number): number => Math.round(value * 1000) / 1000;
    return {
      total_ms: round(total),
      p50_ms: round(rank(sorted, 0.5)),
      p95_ms: round(rank(sorted, 0.95)),
      max_ms: round(sorted.at(-1) ?? 0),
    };
  };

  /** Exactly the 128 rows, each valid, complete and written once, in a file that ends in a newline. */
  function verify(dir: string, count = WRITES, seeded = 0): void {
    const text = readFileSync(join(dir, "ledger.jsonl"), "utf8");
    assert.ok(text.endsWith("\n"));
    const every = text
      .slice(0, -1)
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const rows = every.filter((row) => row.model !== SEED);
    assert.equal(every.length - rows.length, seeded, "the seed row, once, when one was written");
    assert.equal(rows.length, count);
    assert.deepEqual(
      rows.map((row) => String(row.model)).toSorted((a, b) => a.localeCompare(b)),
      Array.from({ length: count }, (_, index) => `m${index}`).toSorted((a, b) =>
        a.localeCompare(b),
      ),
    );
    assert.equal(new Set(rows.map((row) => row.idempotency_key)).size, count);
    for (const row of rows) {
      assert.match(String(row.idempotency_key), pythonRegex(String.raw`^[0-9a-f]{32}\Z`));
      assert.deepEqual(Object.keys(row).slice(0, 4), ["ts", "event", "repo", "surface"]);
      assert.equal(row.host_id, "burst-host");
      assert.equal(row.role, "reviewer");
    }
  }

  function fresh(name: string): string {
    const dir = mkdtempSync(join(tmpdir(), `ledger-burst-${name}-`));
    mkdirSync(join(dir, "work"));
    return dir;
  }

  function sequential(): ReturnType<typeof summary> {
    const dir = fresh("serial");
    try {
      const input = environment(dir);
      const times: number[] = [];
      const start = performance.now();
      for (let index = 0; index < WRITES; index++) {
        const at = performance.now();
        assert.equal(runLedgerMutation("log", argvFor(index), input).status, "handled");
        times.push(performance.now() - at);
      }
      const total = performance.now() - start;
      verify(dir);
      return summary(times, total);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  /** Starts a `node` writer and resolves its first line ("ready"), then the line it prints last. */
  function writer(
    dir: string,
    index: number,
  ): {
    child: ChildProcessByStdio<Writable, Readable, null>;
    ready: Promise<void>;
    done: Promise<Done>;
  } {
    const child = spawn(process.execPath, [import.meta.filename, "writer", dir, String(index)], {
      stdio: ["pipe", "pipe", "inherit"],
    });
    let seen = "";
    const lines = new Promise<string[]>((resolve, reject) => {
      child.on("error", reject);
      child.stdout.on("data", (chunk: Buffer) => (seen += chunk.toString("utf8")));
      child.on("close", (code) =>
        code === 0
          ? resolve(seen.split("\n"))
          : reject(new Error(`writer ${index} exited ${code}`)),
      );
    });
    const ready = new Promise<void>((resolve) => {
      const poll = (chunk: Buffer): void => {
        if (!chunk.toString("utf8").includes("ready")) return;
        child.stdout.off("data", poll);
        resolve();
      };
      child.stdout.on("data", poll);
    });
    return { child, ready, done: lines.then((rows) => JSON.parse(rows[1] ?? "") as Done) };
  }

  /** `existing`: the ledger already holds a row, so no writer creates it or syncs its directory. */
  async function burst(existing: boolean): Promise<ReturnType<typeof summary>> {
    const dir = fresh(existing ? "steady" : "burst");
    try {
      if (existing)
        assert.equal(runLedgerMutation("log", argvFor(-1), environment(dir)).status, "handled");
      const writers = Array.from({ length: WRITES }, (_, index) => writer(dir, index));
      await Promise.all(writers.map((one) => one.ready));
      const release = process.hrtime.bigint();
      for (const one of writers) one.child.stdin.write("go");
      const all = await Promise.all(writers.map((one) => one.done));
      assert.ok(all.every((one) => one.handled));
      verify(dir, WRITES, existing ? 1 : 0);
      const ends = all.map((one) => BigInt(one.end));
      const last = ends.reduce((latest, end) => (end > latest ? end : latest), release);
      return summary(
        ends.map((end) => ms(end - release)),
        ms(last - release),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  await test(`128 durable appends: one after the other and as a burst of writer processes`, async () => {
    const dir = fresh("host");
    const filesystem = execFileSync("df", ["-T", dir], { encoding: "utf8" })
      .trim()
      .split("\n")
      .at(-1);
    rmSync(dir, { recursive: true, force: true });
    const report = {
      host: { cpu: cpus()[0]?.model, threads: cpus().length, node: process.version, filesystem },
      durable,
      sequential: sequential(),
      burst: await burst(false),
      burst_existing_ledger: await burst(true),
    };
    console.log("BURST " + JSON.stringify(report));
    if (process.env.LEDGER_BURST_REPORT !== undefined)
      writeFileSync(process.env.LEDGER_BURST_REPORT, JSON.stringify(report) + "\n");
    const budget = Number(process.env.LEDGER_BURST_BUDGET_MS ?? "");
    if (Number.isFinite(budget) && budget > 0)
      for (const run of [report.burst, report.burst_existing_ledger])
        assert.ok(run.total_ms <= budget, `burst ${run.total_ms} ms > ${budget} ms`);
  });

  /** Python and TypeScript appenders racing on one ledger must not tear, lose or repeat a row. */
  function python(dir: string, index: number): Promise<void> {
    const orch = new URL("../../../../skills/agent-orchestration/scripts/orch.py", import.meta.url);
    return new Promise((resolve, reject) => {
      const child = spawn("python3", [orch.pathname, "log", ...argvFor(index)], {
        cwd: dir,
        stdio: ["ignore", "pipe", "inherit"],
        env: {
          PATH: process.env.PATH,
          HOME: dir,
          LANG: "C.UTF-8",
          PYTHONDONTWRITEBYTECODE: "1",
          AGENT_ORCHESTRATION_ASSETS: join(dir, "assets.yaml"),
          AO_HOST_ID: "burst-host",
          _AO_HANDED_OFF: "1",
        },
      });
      let said = "";
      child.stdout.on("data", (chunk: Buffer) => (said += chunk.toString("utf8")));
      child.on("error", reject);
      child.on("close", (code) =>
        code === 0 && said.startsWith("logged select")
          ? resolve()
          : reject(new Error(`python ${index}: ${code} ${said}`)),
      );
    });
  }

  await test("Python and TypeScript writers share one ledger without losing a row", async () => {
    const dir = fresh("mixed");
    try {
      const count = 64;
      const writers = Array.from({ length: count }, (_, index) => ({
        index,
        ts: index % 2 === 0 ? writer(dir, index) : undefined,
      }));
      const mine = writers.flatMap((one) => (one.ts === undefined ? [] : [one.ts]));
      await Promise.all(mine.map((one) => one.ready));
      for (const one of mine) one.child.stdin.write("go");
      await Promise.all(
        writers.map((one) => (one.ts === undefined ? python(dir, one.index) : one.ts.done)),
      );
      verify(dir, count);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  await test("a TypeScript append waits for a Python writer that holds the ledger lock", async (t) => {
    const dir = fresh("held");
    try {
      const scripts = new URL("../../../../skills/agent-orchestration/scripts", import.meta.url);
      const hold = `import sys; sys.path.insert(0, sys.argv[1]); import orch_ledger
with orch_ledger._sqlite_lock(sys.argv[2]):
    print("held", flush=True); sys.stdin.read()`;
      const lock = join(dir, "ledger.jsonl.write.lock.sqlite");
      const holder = spawn("python3", ["-B", "-c", hold, scripts.pathname, lock], {
        stdio: ["pipe", "pipe", "inherit"],
      });
      t.after(() => {
        holder.kill();
      });
      const closed = new Promise<void>((resolve) => holder.on("close", () => resolve()));
      await new Promise<void>((resolve) => holder.stdout.once("data", () => resolve()));
      const wait = Atomics.wait;
      let released = false;
      const retry = t.mock.method(Atomics, "wait", (...args: Parameters<typeof wait>) => {
        if (!released) released = holder.kill("SIGTERM");
        return wait(...args);
      });
      const result = runLedgerMutation("log", argvFor(0), environment(dir));
      assert.equal(result.status, "handled");
      assert.ok(retry.mock.calls.length > 0, "the append must retry under the held lock");
      verify(dir, 1);
      await closed;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
