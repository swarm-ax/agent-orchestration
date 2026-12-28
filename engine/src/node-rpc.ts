import process from "node:process";
import { buffer } from "node:stream/consumers";

import { rpcDispatch, settings } from "./daemon-rpc.ts";
import { dispatch } from "./dispatcher.ts";
import { emitReply } from "./rpc-wire.ts";
import { routeCommand } from "./slice-router/router.ts";
import { optedIn, readFile } from "./slice-router/wire-assets.ts";

function allows(command: string, assets: unknown): boolean {
  return (
    routeCommand(command, {
      assets,
      env: process.env,
      nativeAvailable: false,
      nodeAvailable: true,
    }).runtime === "node"
  );
}

function permitsCall(command: string, argv: readonly string[], assets: unknown): boolean {
  if (!allows(command, assets)) return false;
  for (const [i, arg] of argv.entries()) {
    if (arg === "--") break;
    if (arg !== "--assets" && !arg.startsWith("--assets=")) continue;
    const path = arg === "--assets" ? argv[i + 1] : arg.slice("--assets=".length);
    if (path === undefined || path === "") return false;
    const env = { ...process.env, AGENT_ORCHESTRATION_ASSETS: path };
    const selected = optedIn([], env, readFile, {});
    if (!selected || !allows(command, selected.assets)) return false;
  }
  return true;
}

export async function nodeRpc(): Promise<number | undefined> {
  if ((await settings()).enabled) return rpcDispatch();
  if ((process.env.FORCE_COLOR ?? "") !== "" && (process.env.NO_COLOR ?? "") === "")
    return dispatch(["--rpc"]);
  const loaded = optedIn([], process.env, readFile, {});
  if (!loaded) return dispatch(["--rpc"]);
  const input = await buffer(process.stdin);
  const { executeRpc } = await import("./rpc-executor.ts");
  const reply = executeRpc(input, null, (command, argv) =>
    permitsCall(command, argv, loaded.assets),
  );
  if (reply === undefined) return dispatch(["--rpc"], input);
  if (reply !== "") emitReply(reply + "\n");
  return process.exitCode === 1 ? 1 : 0;
}
