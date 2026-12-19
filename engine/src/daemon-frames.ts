import { Buffer } from "node:buffer";
import type { Readable } from "node:stream";

import { record } from "./contracts.ts";

export const maxRequest = 1024 * 1024;
export const oversizeReply =
  JSON.stringify({
    jsonrpc: "2.0",
    id: null,
    error: { code: -32600, message: "Request exceeds 1 MiB" },
  }) + "\n";
export class FrameOverflow extends Error {}

// Only LF commits a frame. EOF can interrupt a worker or socket write.
export async function* frames(input: Readable, limit = Infinity): AsyncGenerator<string, void> {
  const parts: Buffer[] = [];
  let size = 0;
  for await (const chunk of input.iterator({ destroyOnReturn: false })) {
    if (!Buffer.isBuffer(chunk)) throw new Error("Expected binary stream");
    let start = 0;
    while (start < chunk.length) {
      const end = chunk.indexOf(10, start);
      const part = chunk.subarray(start, end < 0 ? chunk.length : end);
      size += part.length;
      if (size > limit) throw new FrameOverflow();
      parts.push(part);
      if (end < 0) break;
      yield (parts.length === 1 ? part : Buffer.concat(parts, size)).toString("utf8");
      parts.length = 0;
      size = 0;
      start = end + 1;
    }
  }
}

export function validCwd(value: unknown): value is string {
  return (
    typeof value === "string" && value.length > 0 && value.startsWith("/") && !value.includes("\0")
  );
}

export function invalidCwdReply(id: unknown): string {
  return JSON.stringify({
    jsonrpc: "2.0",
    id: id ?? null,
    error: { code: -32602, message: "Invalid cwd" },
  });
}

export function withCwd(context: string, cwd: string | undefined): string {
  if (cwd === undefined) return context;
  if (context === "null") return JSON.stringify({ cwd });
  return context.slice(0, -1) + ',"cwd":' + JSON.stringify(cwd) + "}";
}

export async function dispatchBatch(
  line: string,
  items: unknown[],
  context: string,
  socketCwd: string | undefined,
  dispatch: (line: string, batch: unknown) => Promise<string>,
): Promise<string> {
  const cwds: (string | undefined)[] = [];
  let hasInvalid = false;
  let mixed = false;
  for (const item of items) {
    const rec = record(item) ? item : undefined;
    if (rec?.cwd !== undefined && !validCwd(rec.cwd)) {
      hasInvalid = true;
      cwds.push(undefined);
      continue;
    }
    const itemCwd = rec && validCwd(rec.cwd) ? rec.cwd : socketCwd;
    if (cwds.length > 0 && itemCwd !== cwds[0]) mixed = true;
    cwds.push(itemCwd);
  }
  if (!hasInvalid && !mixed) return dispatch(withCwd(context, cwds[0]) + "\t" + line, items);
  const replies = await Promise.all(
    items.map(async (item, i) => {
      const rec = record(item) ? item : undefined;
      if (rec?.cwd !== undefined && !validCwd(rec.cwd))
        return "id" in rec ? invalidCwdReply(rec.id) : "";
      return dispatch(withCwd(context, cwds[i]) + "\t" + JSON.stringify(item), item);
    }),
  );
  const out = replies.filter((reply) => reply !== "");
  return out.length === 0 ? "" : "[" + out.join(",") + "]";
}

export function validContext(
  value: unknown,
): value is { env: Record<string, unknown>; umask: number } {
  if (!record(value) || Object.keys(value).length !== 2 || !record(value.env)) return false;
  const mask = value.umask;
  if (typeof mask !== "number" || !Number.isInteger(mask) || mask < 0 || mask > 0o777) return false;
  if (Buffer.byteLength(JSON.stringify(value)) > 128 * 1024) return false;
  return Object.entries(value.env).every(
    ([key, entry]) =>
      key !== "" &&
      !key.includes("=") &&
      !key.includes("\0") &&
      key.isWellFormed() &&
      typeof entry === "string" &&
      !entry.includes("\0") &&
      entry.isWellFormed(),
  );
}
