import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { interpreter } from "./daemon-path.ts";
import { bridge } from "./dispatcher.ts";

export const workerArgs = [fileURLToPath(new URL("./cli.ts", import.meta.url)), "--rpc-worker"];
export const deferred = '{"status":"defer"}';
export const unavailable = "RPC requires Python; action: install python3 and restore bridge.py";

export function pythonBridge(env = process.env): boolean {
  return existsSync(bridge) && interpreter(env) !== undefined;
}

export function workerFrame(request: unknown): string {
  return "null\t" + JSON.stringify(request) + "\n";
}
