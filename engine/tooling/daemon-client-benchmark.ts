import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { realpathSync, statSync } from "node:fs";
import { delimiter, join } from "node:path";
import process from "node:process";

import { query } from "./daemon-fixture.ts";
import { acquireVerifySlot, lowerPriorityLocally, withVerifySlot } from "./local-priority.ts";
import { SCRATCH_ENV_VARS, withScratchDir } from "./scratch-dir.ts";
import { socketTempPrefix } from "./socket-temp.ts";

const BENCH_SCRATCH_BYTES = 400 * 2 ** 20;
const PASSED_ENV_VARS = [
  ...SCRATCH_ENV_VARS,
  "CI",
  "AO_VERIFY_SLOT",
  "AO_VERIFY_SLOT_HELD",
  "AO_NATIVE_BUILD_SLOT_HELD",
] as const;

const root = process.cwd();
const entry = "tooling/daemon-client-probe.ts";
const check = process.argv[2] === "check";
const raw = query(1);

function childEnv(dir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    HOME: dir,
    XDG_RUNTIME_DIR: dir,
    PATH: [process.env.PATH, "/usr/bin", "/bin"].filter(Boolean).join(delimiter),
    PYTHONDONTWRITEBYTECODE: "1",
  };
  for (const name of PASSED_ENV_VARS) {
    const value = process.env[name];
    if (value !== undefined && value !== "") env[name] = value;
  }
  return env;
}

function fitsSocket(dir: string): boolean {
  const real = realpathSync(dir);
  return (
    socketTempPrefix("ao-native-client-", dir) === join(dir, "ao-native-client-") &&
    socketTempPrefix("ao-native-client-", real) === join(real, "ao-native-client-")
  );
}

async function withBenchScratch<T>(work: (dir: string) => Promise<T>): Promise<T> {
  const outcome = await withScratchDir("ao-daemon-bench-", BENCH_SCRATCH_BYTES, async (dir) =>
    fitsSocket(dir) ? ({ ran: true, value: await work(dir) } as const) : ({ ran: false } as const),
  );
  if (outcome.ran) return outcome.value;
  return withScratchDir("ao-daemon-bench-", BENCH_SCRATCH_BYTES, work, { root: "/tmp" });
}

function run(file: string, args: string[], options: { input?: string; env: NodeJS.ProcessEnv }) {
  const result = spawnSync(file, args, { ...options, encoding: "utf8", timeout: 30000 });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(result.stderr, "");
  return result.stdout;
}

function stats(ns: number[]) {
  const sorted = ns.slice().sort((a, b) => a - b);
  return [0.5, 0.95, 0.99].map((p) => (sorted[Math.ceil(sorted.length * p) - 1] ?? 0) / 1e6);
}

function measure(
  label: string,
  command: string[],
  runNumber: number,
  reply: string,
  dir: string,
): void {
  const invoke = (...args: string[]) =>
    run("nice", ["-n", "19", ...command, root, ...args], { env: childEnv(dir) });
  const startup: number[] = [];
  const request: number[] = [];
  for (let i = 0; i < 20; i++) {
    let start = process.hrtime.bigint();
    invoke("startup");
    startup.push(Number(process.hrtime.bigint() - start));
    start = process.hrtime.bigint();
    assert.equal(invoke("request", raw), reply);
    request.push(Number(process.hrtime.bigint() - start));
  }
  const result = JSON.parse(invoke("bench", raw, "1000", "100")) as {
    samples: number[];
    reply: string;
  };
  assert.equal(result.samples.length, 1000);
  assert.equal(result.reply, reply);
  const rtt = stats(result.samples);
  console.log(
    JSON.stringify({
      runtime: label,
      run: runNumber,
      rtt_ms: rtt,
      startup_ms: stats(startup),
      end_to_end_ms: stats(request),
    }),
  );
  if (!check) assert.ok(rtt[0] !== undefined && rtt[0] < 1, `${label} p50 must be below 1 ms`);
}

async function benchmark(dir: string, binary: string): Promise<void> {
  let errors = "";
  const worker = spawn(
    "nice",
    ["-n", "19", process.execPath, "src/cli.ts", "daemon", "--foreground"],
    {
      env: childEnv(dir),
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  worker.stderr.on("data", (chunk: Buffer) => {
    errors += chunk.toString();
    process.stderr.write(chunk);
  });
  const closed = once(worker, "close");
  try {
    const ready = once(worker.stdout, "data", { signal: AbortSignal.timeout(10000) });
    assert.match(String(await Promise.race([ready, closed])), /^listening /u);
    const reply = run("nice", ["-n", "19", "python3", "-I", "bridge.py"], {
      input: raw,
      env: childEnv(dir),
    });
    for (let i = 1; i <= 3; i++) {
      if (check || i % 2 === 0) measure("compiled", [binary], i, reply, dir);
      if (check) continue;
      measure("node", [process.execPath, entry], i, reply, dir);
      if (i % 2 !== 0) measure("compiled", [binary], i, reply, dir);
    }
  } catch (error) {
    if (worker.exitCode === null && worker.signalCode === null) worker.kill();
    await closed;
    throw new Error(`Daemon benchmark failed; daemon stderr:\n${errors}`, { cause: error });
  } finally {
    if (worker.exitCode === null && worker.signalCode === null) worker.kill();
    await closed;
  }
}

async function main(): Promise<void> {
  lowerPriorityLocally();
  await withVerifySlot("verify", async () => {
    const buildSlot = acquireVerifySlot("native-build");
    try {
      await withBenchScratch(async (dir) => {
        const binary = dir + "/client";
        const start = process.hrtime.bigint();
        run(
          "node_modules/.bin/scriptc",
          [
            "build",
            entry,
            "--node-islands",
            "off",
            "--strip",
            "--no-keep-llvm",
            "--print",
            "diagnostics",
            "-o",
            binary,
          ],
          {
            env: {
              ...process.env,
              HOME: dir,
              SCRIPTC_CHECKER_SERVER: "0",
              SCRIPTC_CODEGEN_SERVER: "0",
            },
          },
        );
        if (check) {
          const reuse = process.argv[3] === "--orch";
          const orch = reuse ? process.argv[4] : dir + "/orch";
          assert.ok(orch !== undefined && orch !== "", "--orch requires a native executable path");
          const args = process.argv.slice(reuse ? 5 : 3);
          process.stdout.write(
            run(
              process.execPath,
              [...args, "tooling/daemon-client-native.process.test.ts", binary],
              {
                env: childEnv(dir),
              },
            ),
          );
          if (!reuse)
            run(process.execPath, ["tooling/native-build.ts", "native", orch], {
              env: { ...process.env, HOME: dir },
            });
          buildSlot.release();
          process.stdout.write(
            run(process.execPath, [...args, "tooling/native-rpc.process.test.ts", orch], {
              env: childEnv(dir),
            }),
          );
          if (process.platform === "darwin") await benchmark(dir, binary);
        } else {
          buildSlot.release();
          console.log(
            JSON.stringify({
              binary_bytes: statSync(binary).size,
              build_ms: Number(process.hrtime.bigint() - start) / 1e6,
            }),
          );
          await benchmark(dir, binary);
        }
      });
    } finally {
      buildSlot.release();
    }
  });
}

await main();
