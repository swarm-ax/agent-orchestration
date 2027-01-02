import { Buffer } from "node:buffer";
import { readSync } from "node:fs";
import process from "node:process";

import type { SelectCapture } from "./commands/ops/discover.ts";
import { earlyAnswer } from "./commands/shared/early-answer.ts";
import { hookHelp, hookUsage } from "./commands/shared/hook-help.ts";
import { dispatch, dispatchAndWait } from "./dispatcher.ts";
import { contractStream } from "./encoding.ts";
import { reviewStream } from "./reviews.ts";
import { prepareBridgeArgv, splitSelectPrefix } from "./slice-router/bridge-discovery.ts";

const probeLimit = 16_384;
const probeWaitMs = 5_000;

function probe(): number {
  // UTF-8 uses at most four bytes per code point. Read one extra character
  // so that input past the Python probe's limit cannot be accepted.
  const input = Buffer.alloc(4 * (probeLimit + 1));
  let length = 0;
  let pause: Int32Array | undefined;
  let deadline: number | undefined;
  try {
    while (length < input.length) {
      let count: number;
      try {
        count = readSync(0, input, length, input.length - length, null);
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "EAGAIN")) return 1;
        // A non-blocking fd 0 (opened by the node:process ESM facade) raises EAGAIN until bytes arrive.
        deadline ??= performance.now() + probeWaitMs;
        if (performance.now() >= deadline) return 1;
        pause ??= new Int32Array(new SharedArrayBuffer(4));
        Atomics.wait(pause, 0, 0, 2);
        continue;
      }
      if (count === 0) break;
      length += count;
      deadline = undefined;
    }
    const payload = input.toString("utf8", 0, length);
    if (Array.from(payload).length > probeLimit) return 1;
    const value: unknown = JSON.parse(payload);
    return value !== null && typeof value === "object" && !Array.isArray(value) ? 0 : 1;
  } catch {
    return 1;
  }
}

// `hook lifecycle [--harness H] [--events-path P] < event.json`: AO_HOOKS=0 skips all work.
async function lifecycleHook(): Promise<number> {
  if (process.env.AO_HOOKS === "0") return 0;
  try {
    const { runHookMain } = await import("./lifecycle-hook-cli.ts");
    await runHookMain(process.argv.slice(4));
  } catch {
    // Fail open: a receiver failure never blocks the session.
  }
  return 0;
}

// `hook stop [--harness claude|codex|antigravity] [--status] < event.json`: AO_HOOK_STOP=off
// skips all work. Always prints one JSON line (except --status) and exits 0 (fail-open).
async function stopHook(): Promise<number> {
  try {
    const { runStopHookCli } = await import("./supervision/stop-hook.ts");
    return await runStopHookCli(process.argv.slice(4), process.env);
  } catch {
    process.stdout.write("{}\n");
    return 0;
  }
}

// `hook pre-tool-use < event.json`: AO_CMD_GUARD=0 skips all work. Exit 2 blocks the call, so
// unexpected arguments print usage and exit 1, which harnesses treat as allow.
async function preToolUseHook(): Promise<number> {
  if (process.env.AO_CMD_GUARD === "0") return 0;
  if (process.argv.length !== 4) {
    console.error("usage: orch hook pre-tool-use < event.json");
    return 1;
  }
  try {
    const { runPreToolUse } = await import("../tooling/guard/hook.ts");
    return await runPreToolUse(process.env);
  } catch {
    return 0;
  }
}

async function selfCheck(): Promise<number> {
  // scriptc exposes defines to commands. AO_* names would steer board, tick and snapshot to Python.
  const { buildStamp } = await import("./build-stamp.ts");
  const { sourceHash, engineVersion, sourceTree } = buildStamp();
  if (sourceHash !== "") {
    console.log(
      JSON.stringify({
        schema: 2,
        source_hash: sourceHash,
        platform: process.platform,
        arch: process.arch,
      }),
    );
    return 0;
  }
  if (engineVersion === "" || sourceTree === "") {
    console.error(
      "self-check unavailable: binary was not built with AO_BUILD_ENGINE_VERSION and AO_BUILD_SOURCE_TREE",
    );
    return 1;
  }
  console.log(
    JSON.stringify({
      schema: 1,
      engine_version: engineVersion,
      source_tree: sourceTree,
      platform: process.platform,
      arch: process.arch,
    }),
  );
  return 0;
}

function useDaemonClient(): boolean {
  return process.argv.length === 3 && process.argv[2] === "--rpc";
}

async function runCommand(
  argv: string[],
  ported:
    | ((argv: string[], selectCapture?: SelectCapture) => Promise<number | undefined>)
    | undefined,
  native: boolean | undefined,
): Promise<number | undefined> {
  const early = earlyAnswer(argv);
  if (early !== undefined) return early;
  const selectCapture: SelectCapture | undefined =
    splitSelectPrefix(argv) !== undefined ? {} : undefined;
  const done = await ported?.(argv, selectCapture);
  if (done !== undefined) return done;
  if (selectCapture?.argvRejected === true) return dispatch(argv, undefined, native);
  const prepared = prepareBridgeArgv(argv, { selectCapture });
  if (prepared.status === "exit") return prepared.code;
  if (selectCapture !== undefined && prepared.argv.length > argv.length && ported !== undefined) {
    selectCapture.bridged = true;
    const held = await ported(argv, selectCapture);
    if (held !== undefined) return held;
  }
  if (prepared.afterSuccess !== undefined) {
    const code = await dispatchAndWait(prepared.argv, native);
    if (code === 0) {
      try {
        prepared.afterSuccess();
      } catch {
        // Advisory post-handoff work (cache save or stderr note) must never alter Python's exit code.
      }
    }
    return code;
  }
  return dispatch(prepared.argv, undefined, native);
}

/** `ported` runs a command in TypeScript when the settings opt in (`slice-router/wire.ts`). */
export async function main(
  ported?: (argv: string[], selectCapture?: SelectCapture) => Promise<number | undefined>,
  native?: boolean,
): Promise<number | undefined> {
  if (process.platform === "win32") {
    console.error("Windows is not supported; supported platforms are Linux and macOS");
    return 2;
  }
  if (process.argv.length === 3 && process.argv[2] === "--self-check") return selfCheck();
  if (process.argv.length === 2 && process.env.AO_INTERNAL_STREAM === "atomic-exchange")
    return (await import("./atomic-exchange.ts")).checkExchange();
  if (process.argv.length === 2 && process.env.AO_INTERNAL_STREAM === "contracts") {
    try {
      process.stdout.write(contractStream());
      return 0;
    } catch {
      return 1;
    }
  }
  if (process.argv.length === 2 && process.env.AO_INTERNAL_STREAM === "reviews") {
    try {
      console.log(JSON.stringify(reviewStream()));
      return 0;
    } catch {
      return 1;
    }
  }
  if (process.argv.length === 2 && process.env.AO_INTERNAL_STREAM === "brief") {
    const { briefStream } = await import("./brief.ts");
    console.log(JSON.stringify(briefStream()));
    return 0;
  }
  if (process.argv.length === 2 && process.env.AO_INTERNAL_STREAM === "receipt") {
    const { receiptStream } = await import("./receipt.ts");
    console.log(JSON.stringify(await receiptStream()));
    return 0;
  }
  if (process.argv.length === 5 && process.env.AO_INTERNAL_STREAM === "ledger") {
    const { run } = await import("./index-store/session.ts");
    run();
    return 0;
  }
  if (useDaemonClient()) {
    const { rpcDispatch } = await import("./daemon-rpc.ts");
    return rpcDispatch(native);
  }
  if (process.argv[2] !== "hook") return runCommand(process.argv.slice(2), ported, native);
  return hook();
}

function hook(): number | Promise<number> {
  const subcommand = process.argv[3];
  // Harness hooks: each loads its module lazily and always exits 0 unless the guard blocks (2).
  if (subcommand === "lifecycle") return lifecycleHook();
  if (subcommand === "stop") return stopHook();
  if (subcommand === "pre-tool-use") return preToolUseHook();
  if (process.argv.length === 4) {
    if (subcommand === "probe") return probe();
    if (subcommand === "--help" || subcommand === "-h") {
      process.stdout.write(hookHelp.hook);
      return 0;
    }
  }
  console.error(hookUsage);
  return 2;
}
