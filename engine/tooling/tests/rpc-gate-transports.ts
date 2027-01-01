import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";

import { LanePool } from "../../src/daemon-pool.ts";
import { workerProcess } from "../../src/daemon-worker.ts";
import { selectReceiptBackend } from "../../src/idempotency-store.ts";
import { transportSend } from "../../src/mcp/proxy.ts";
import {
  dispatchSliceA,
  dispatchSliceB,
  dispatchSliceC,
  isSliceB,
  SLICE_A_COMMANDS,
} from "../../src/slice-router/entry.ts";
import { runKeyed } from "../../src/slice-router/keyed-cli.ts";

export const transports = ["frame", "daemon", "pool", "MCP"] as const;
type Transport = (typeof transports)[number];
type Caller = { cwd: string; env: NodeJS.ProcessEnv; umask: number };
type Request = { params: { command: string; argv: string[] } };
const unwrap = (raw: string | undefined) =>
  raw === undefined ? undefined : (JSON.parse(raw) as { result: unknown }).result;

export function direct({ params: { command, argv } }: Request, { cwd, env }: Caller): unknown {
  const handler = new Set<string>(SLICE_A_COMMANDS).has(command)
    ? dispatchSliceA
    : isSliceB(command)
      ? dispatchSliceB
      : dispatchSliceC;
  const answer = runKeyed(
    command,
    argv,
    handler,
    { cwd, route: { env, assets: {}, nativeAvailable: false, nodeAvailable: true } },
    selectReceiptBackend,
  );
  return answer?.status === "handled"
    ? { status: answer.exitCode, stdout: answer.stdout, stderr: answer.stderr }
    : undefined;
}
export async function send(transport: Transport, req: Request, caller: Caller): Promise<unknown> {
  const frame = JSON.stringify(caller) + "\t" + JSON.stringify(req);
  if (transport === "frame") {
    const out = spawnSync(
      process.execPath,
      [join(import.meta.dirname, "../../src/cli.ts"), "--rpc-worker"],
      { input: frame + "\n", encoding: "utf8", timeout: 30000 },
    );
    assert.equal(out.status, 0, out.stderr);
    return unwrap(out.stdout);
  }
  if (transport === "daemon") {
    const lane = await workerProcess(() => {}, { delay: 0, durable: false }, "ts");
    try {
      return unwrap(await lane.dispatch(frame, false));
    } finally {
      lane.close();
    }
  }
  if (transport === "pool") {
    const pool = new LanePool({ maxWorkers: 2, timeoutMs: 30000, durable: false, backend: "ts" });
    try {
      return unwrap(await pool.dispatch(frame, req));
    } finally {
      await pool.close();
    }
  }
  // These transports create one child in the caller directory, with no separate worker context.
  const prev = process.cwd();
  process.chdir(caller.cwd);
  try {
    return ((await transportSend(30000, caller.env)(req)) as { result: unknown }).result;
  } finally {
    process.chdir(prev);
  }
}
