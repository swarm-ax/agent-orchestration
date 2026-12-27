import { Buffer } from "node:buffer";
import { readFileSync } from "node:fs";
import process from "node:process";

import { assets } from "./assets-path.ts";
import { record } from "./contracts.ts";
import type { Settings } from "./daemon-settings.ts";
import { dispatch } from "./dispatcher.ts";
import { emitReply, engineDir, lossy, lossyEnvironment } from "./rpc-wire.ts";

export { assets };

export async function settings(server = false): Promise<Settings> {
  const defaults: Settings = {
    enabled: false,
    idle: 1800,
    capacity: 4096,
    delay: 2,
    durable: false,
  };
  if (process.env.AO_NO_DAEMON === "1") return defaults;
  try {
    const input = readFileSync(assets(), "utf8");
    if (
      !input.includes("daemon") ||
      (!server &&
        !input.split("\n").some((line) => {
          if (!line.slice(0, line.indexOf(":")).includes("mode")) return false;
          const value = line.slice(line.indexOf(":") + 1).trimStart();
          return (
            value.startsWith("on") ||
            value.startsWith("auto") ||
            value.startsWith('"') ||
            value.startsWith("'")
          );
        }))
    )
      return defaults;
    const { parsedSettings } = await import("./daemon-settings.ts");
    return parsedSettings(input);
  } catch (error) {
    if (
      server &&
      error instanceof Error &&
      error.message.includes("action: set preferences.daemon.")
    )
      throw error;
    return defaults;
  }
}

// A lost reply can follow a committed write. Keep unkeyed mutations local.
function retryable(request: unknown): boolean {
  if (Array.isArray(request)) return request.every(retryable);
  if (!record(request) || request.method !== "mutate") return true;
  const params = request.params;
  if (!record(params) || !Array.isArray(params.argv)) return false;
  return params.argv.some(
    (arg: unknown) =>
      typeof arg === "string" &&
      (arg === "--idempotency-key" || arg.startsWith("--idempotency-key=")),
  );
}

export function keyed(request: unknown): boolean {
  return record(request) && request.method === "mutate" && retryable(request);
}

export async function rpcDispatch(
  native?: boolean,
  local?: (input: Buffer) => number | undefined,
): Promise<number | undefined> {
  const enabled = (await settings()).enabled;
  if ((!enabled && !local) || lossyEnvironment()) return dispatch(["--rpc"], undefined, native);
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) if (Buffer.isBuffer(chunk)) chunks.push(chunk);
  const input = Buffer.concat(chunks);
  const direct = () => local?.(input) ?? dispatch(["--rpc"], input, native);
  if (!enabled) return direct();
  const raw = input.toString("utf8");
  if (!lossy(raw)) {
    let request: unknown;
    try {
      request = JSON.parse(raw);
    } catch {
      return direct();
    }
    if (!retryable(request)) return direct();
    let reply: string | undefined;
    if (native === true || local !== undefined) {
      const client = await import("./daemon-client.ts");
      let identity: ReturnType<typeof client.checkoutIdentity>;
      try {
        identity = client.checkoutIdentity(engineDir(native));
      } catch {
        return direct();
      }
      reply = await client.remote(raw, identity);
    } else {
      const { remote } = await import("./daemon-checkout.ts");
      reply = await remote(raw);
    }
    if (reply !== undefined) {
      emitReply(reply, true);
      return process.exitCode === 1 ? 1 : 0;
    }
  }
  return direct();
}
