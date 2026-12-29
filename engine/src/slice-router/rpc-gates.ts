import { keyedMutation, type KeyedRun } from "../rpc-idempotency.ts";
import * as slices from "./entry.ts";
import { gateCall, keyedGates } from "./keyed-gates.ts";
import { optedIn, readFile } from "./wire-assets.ts";
import type { Dispatch } from "./wire.ts";

export { keyedGates };
export { takeKey } from "./keyed-cli.ts";
const sliceA = new Set<string>(slices.SLICE_A_COMMANDS);
export type Permit = (command: string, argv: readonly string[]) => boolean;
type Caller = Parameters<KeyedRun>[2] & { permit?: Permit };
export function rpcHandler(command: string): Dispatch {
  return sliceA.has(command)
    ? slices.dispatchSliceA
    : slices.isSliceB(command)
      ? slices.dispatchSliceB
      : slices.dispatchSliceC;
}
function nodeRoute(command: string, argv: string[], env: NodeJS.ProcessEnv) {
  const loaded = optedIn(argv, env, readFile, {});
  if (loaded?.engine !== "ts") return;
  const route = { assets: loaded.assets, env, nativeAvailable: false, nodeAvailable: true };
  return slices.routeCommand(command, route).runtime === "node" ? route : undefined;
}

export function rpcMutation(
  command: string,
  argv: string[],
  caller: Caller,
  key: string,
): ReturnType<typeof keyedMutation> {
  if (!keyedGates.has(command)) return keyedMutation(command, argv, caller, key);
  const { cwd, env, permit } = caller;
  if (env.AO_DAEMON_BACKEND === "python" || argv.includes("--json")) return;
  // The executor already checked an injected permit, including explicit assets.
  const route = permit
    ? { env, assets: {}, nativeAvailable: false, nodeAvailable: true }
    : nodeRoute(command, argv, env);
  if (!route) return;
  const handler = rpcHandler(command);
  let gate;
  try {
    gate = gateCall(command, argv, caller, (name, args) => handler(name, args, { cwd, route }));
  } catch {
    return;
  }
  if (!gate) return;
  const { assets } = gate.ns;
  if (
    !permit &&
    typeof assets === "string" &&
    !nodeRoute(command, argv, { ...env, AGENT_ORCHESTRATION_ASSETS: assets })
  )
    return;
  return keyedMutation(command, argv, caller, key, undefined, gate);
}
