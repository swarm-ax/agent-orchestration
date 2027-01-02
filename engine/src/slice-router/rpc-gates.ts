import { holdFile } from "../commands/landing/forge/file-lock.ts";
import { useFileLock } from "../commands/landing/forge/node-locks.ts";
import { fileFlock } from "../idempotency-store.ts";
import { keyedMutation, type KeyedRun } from "../rpc-idempotency.ts";
import * as slices from "./entry.ts";
import { gateCall, keyedGates, unkeyed } from "./keyed-gates.ts";
import { optedIn, readFile } from "./wire-assets.ts";
import type { Dispatch } from "./wire.ts";

useFileLock(holdFile);

export { keyedGates };
export { takeKey } from "./keyed-cli.ts";
const sliceA = new Set<string>(slices.SLICE_A_COMMANDS);
export type Permit = (command: string, argv: readonly string[]) => boolean;
type Caller = Parameters<KeyedRun>[2];
export function rpcHandler(command: string): Dispatch {
  return sliceA.has(command)
    ? slices.dispatchSliceA
    : slices.isSliceB(command)
      ? slices.dispatchSliceB
      : slices.dispatchSliceC;
}
export function nodeRoute(
  command: string,
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
  pipe = false,
): slices.RouteContext | undefined {
  const options = { defaultEngine: "ts" } as const;
  const loaded = optedIn(argv, env, readFile, options);
  if (!loaded || (!pipe && loaded.engine !== "ts")) return;
  const route = {
    ...options,
    assets: loaded.assets,
    env,
    nativeAvailable: false,
    nodeAvailable: true,
  };
  return slices.routeCommand(command, route).runtime === "node" ? route : undefined;
}

export function rpcMutation(
  command: string,
  argv: string[],
  caller: Caller,
  key: string,
): ReturnType<typeof keyedMutation> {
  if (!keyedGates.has(command)) return keyedMutation(command, argv, caller, key, fileFlock);
  const { cwd, env } = caller;
  if (env.AO_DAEMON_BACKEND === "python" || argv.includes("--json")) return;
  const pipe = caller.pipe === true;
  const route = nodeRoute(command, argv, env, pipe);
  if (!route) return;
  const handler = rpcHandler(command);
  let gate;
  try {
    gate = gateCall(command, argv, caller, (name, args, invocation) =>
      handler(name, args, { cwd, route: { ...route, env: invocation.env } }),
    );
  } catch {
    return;
  }
  if (!gate) return;
  const { assets } = gate.ns;
  if (
    typeof assets === "string" &&
    !nodeRoute(command, argv, { ...env, AGENT_ORCHESTRATION_ASSETS: assets }, pipe)
  )
    return;
  // Without a probe a fresh key belongs to Python. For any other, check for a
  // defer up to the first effect, before the store creates its lock directory.
  // Existing keys still go through conflict detection and revalidation.
  const { probe } = gate;
  const admit = () => probe !== undefined && !unkeyed(probe());
  return keyedMutation(command, argv, caller, key, fileFlock, undefined, { ...gate, admit });
}
