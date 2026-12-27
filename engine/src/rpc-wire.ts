import { Buffer } from "node:buffer";
import { isAbsolute, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { daemonReply, isRpcResponse } from "./contracts.ts";

export function engineDir(native?: boolean): string {
  const dir = process.env.AO_ENGINE_DIR ?? "";
  return native === true && isAbsolute(dir)
    ? resolve(dir)
    : resolve(fileURLToPath(new URL("..", import.meta.url)));
}

function recoverId(reply: unknown): string | number | null {
  if (typeof reply !== "object" || reply === null || !("id" in reply)) return null;
  const id = reply.id;
  if (typeof id === "string") return id;
  return typeof id === "number" && Number.isFinite(id) && Math.abs(id) <= Number.MAX_SAFE_INTEGER
    ? id
    : null;
}

export function emitReply(raw: string, daemon = false): void {
  if (raw === "") return;
  let reply: unknown = null;
  try {
    reply = JSON.parse(raw);
    if (
      Array.isArray(reply)
        ? reply.length > 0 && reply.every(isRpcResponse)
        : isRpcResponse(reply) || (daemon && daemonReply(reply))
    ) {
      process.stdout.write(raw);
      return;
    }
  } catch {
    reply = null;
  }
  const error = {
    code: -32603,
    message: "Invalid dispatcher reply. The command may have run. Check history before retrying.",
  };
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: recoverId(reply), error }) + "\n");
  process.exitCode = 1;
}

export function lossy(value: string): boolean {
  return value.includes("\uFFFD") || Buffer.from(value, "utf8").toString("utf8") !== value;
}

export function lossyEnvironment(): boolean {
  return (
    Object.getOwnPropertyNames(process.env).some(lossy) ||
    Object.entries(process.env).some(
      ([key, value]) => lossy(key) || value === undefined || lossy(value),
    )
  );
}
