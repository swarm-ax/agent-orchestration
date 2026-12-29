import { isAbsolute, resolve } from "node:path";

import { keyedMutation, type KeyedRun } from "../rpc-idempotency.ts";
import * as slices from "./entry.ts";
import { gateCall, keyedGates } from "./keyed-gates.ts";
import { given } from "./keyed-stands.ts";
import { optedIn, readFile } from "./wire-assets.ts";

export { keyedGates };
export { takeKey } from "./keyed-cli.ts";
const sliceA = new Set<string>(slices.SLICE_A_COMMANDS);
type Caller = Parameters<KeyedRun>[2];

export function dispatchRpc(
  command: string,
  argv: readonly string[],
  caller: Caller,
  route: slices.RouteContext = {
    env: caller.env,
    assets: { preferences: { runtime: { engine: "ts" } } },
    nativeAvailable: false,
    nodeAvailable: true,
  },
): ReturnType<KeyedRun> {
  const handler = sliceA.has(command)
    ? slices.dispatchSliceA
    : slices.isSliceB(command)
      ? slices.dispatchSliceB
      : slices.dispatchSliceC;
  return handler(command, argv, { cwd: caller.cwd, route });
}

function nodeRoute(command: string, argv: string[], { cwd, env }: Caller) {
  const loaded = optedIn(argv, env, (path) => readFile(resolve(cwd, path)), {});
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
  const { cwd, env } = caller;
  if (env.AO_DAEMON_BACKEND === "python" || argv.includes("--json")) return;
  const route = nodeRoute(command, argv, caller);
  if (!route) return;
  const run: KeyedRun = (name, args, at) => dispatchRpc(name, args, at, route);
  let gate;
  try {
    gate = gateCall(command, argv, caller, run);
  } catch {
    // Opaque argv can require Python before any reservation.
    return;
  }
  if (!gate) return;
  // Landing interprets naive reset times with the worker offset even for an explicit --now.
  const differentZone = env.TZ !== process.env.TZ;
  if (command === "land-check" && (given(gate.ns.now) || differentZone)) return;
  if (differentZone && (command === "select" || !given(gate.ns.now))) return;
  const { assets, ledger, repo_dir } = gate.ns;
  // Round ports can pass relative paths directly to the worker's filesystem.
  if (
    command === "review-round" &&
    cwd !== process.cwd() &&
    [ledger, assets ?? env.AGENT_ORCHESTRATION_ASSETS, repo_dir].some(
      (path) => given(path) && !isAbsolute(path),
    )
  )
    return;
  if (
    typeof assets === "string" &&
    !nodeRoute(command, argv, { cwd, env: { ...env, AGENT_ORCHESTRATION_ASSETS: assets } })
  )
    return;
  // Passing the CLI callback here would opt out of the daemon's group sync.
  return keyedMutation(command, argv, caller, key, undefined, gate);
}
