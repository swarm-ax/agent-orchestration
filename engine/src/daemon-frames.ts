import { Buffer } from "node:buffer";
import type { Readable } from "node:stream";

import { record } from "./contracts.ts";
import { guardedRequest } from "./rpc-keyed-guard.ts";
export { guardedRequest, rpcAdvice, vetoedFrame, vetoedRequest } from "./rpc-keyed-guard.ts";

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

export type LineReader = { next: () => Promise<string | undefined>; close: () => void };

/**
 * The same LF framing as `frames`, read from `data` events. Each line skips the async
 * iterator and generator hops; readers queue in order and get `undefined` at EOF, or the
 * stream error after any complete lines. Unread lines pause `input` at `highWater` lines or
 * `highWaterBytes` bytes. The error listener stays for the stream's lifetime, so a late reset
 * after the reader stopped is not an uncaught exception.
 */
export function lineReader(
  input: Readable,
  limit = Infinity,
  highWater = 64,
  highWaterBytes = 256 * 1024,
): LineReader {
  const parts: Buffer[] = [];
  const ready: string[] = [];
  const sizes: number[] = [];
  const waiters: { resolve: (line: string | undefined) => void; reject: (e: Error) => void }[] = [];
  let size = 0;
  let readyBytes = 0;
  let failure: Error | undefined;
  let done = false;
  let paused = false;
  function take(): string | undefined {
    readyBytes -= sizes.shift() ?? 0;
    return ready.shift();
  }
  function full() {
    return ready.length >= highWater || readyBytes >= highWaterBytes;
  }
  function settle() {
    while (waiters.length > 0 && ready.length > 0) waiters.shift()?.resolve(take());
    if (!done || ready.length > 0) return;
    for (const waiter of waiters.splice(0))
      if (failure === undefined) waiter.resolve(undefined);
      else waiter.reject(failure);
  }
  function stop(error?: Error) {
    if (done) return;
    done = true;
    failure = error;
    input.off("data", onData);
    input.off("end", onEnd);
    input.off("close", onEnd);
    input.pause();
    settle();
  }
  function onEnd() {
    stop();
  }
  function onError(error: Error) {
    stop(error);
  }
  function onData(chunk: unknown) {
    if (!Buffer.isBuffer(chunk)) return stop(new Error("Expected binary stream"));
    let start = 0;
    while (start < chunk.length) {
      const end = chunk.indexOf(10, start);
      const part = chunk.subarray(start, end < 0 ? chunk.length : end);
      size += part.length;
      if (size > limit) return stop(new FrameOverflow());
      parts.push(part);
      if (end < 0) break;
      ready.push((parts.length === 1 ? part : Buffer.concat(parts, size)).toString("utf8"));
      sizes.push(size);
      readyBytes += size;
      parts.length = 0;
      size = 0;
      start = end + 1;
    }
    settle();
    if (full() && !paused) {
      paused = true;
      input.pause();
    }
  }
  input.on("data", onData);
  input.once("end", onEnd);
  input.once("close", onEnd);
  input.on("error", onError);
  return {
    next() {
      if (ready.length > 0) {
        const line = take();
        if (paused && !full() && !done) {
          paused = false;
          input.resume();
        }
        return Promise.resolve(line);
      }
      if (done) return failure === undefined ? Promise.resolve(undefined) : Promise.reject(failure);
      return new Promise((resolve, reject) => waiters.push({ resolve, reject }));
    },
    close() {
      stop();
    },
  };
}

/** `lineReader` as an iterable; leaving the loop stops reading without destroying `input`. */
export function lines(input: Readable, limit = Infinity): AsyncIterable<string> {
  const reader = lineReader(input, limit);
  const done = { done: true, value: undefined } as const;
  return {
    [Symbol.asyncIterator]: () => ({
      next: () =>
        reader.next().then((value) => (value === undefined ? done : { done: false, value })),
      return: () => {
        reader.close();
        return Promise.resolve(done);
      },
    }),
  };
}

export const invalidRequestReply =
  '{"jsonrpc":"2.0","id":null,"error":{"code":-32600,"message":"Invalid Request"}}';

export function validCwd(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.startsWith("/") &&
    !value.includes("\0") &&
    value.isWellFormed()
  );
}

function validRpcId(value: unknown): boolean {
  return (
    value === null ||
    typeof value === "string" ||
    (typeof value === "number" && Number.isFinite(value))
  );
}

export function hasRpcHeader(item: unknown): item is Record<string, unknown> {
  return (
    record(item) &&
    item.jsonrpc === "2.0" &&
    typeof item.method === "string" &&
    (!("id" in item) || validRpcId(item.id))
  );
}

function advanceValue(line: string, start: number): number {
  const ch = line[start];
  if (ch === '"') return advanceString(line, start);
  if (ch !== "{" && ch !== "[") {
    let i = start;
    while (i < line.length && line[i] !== "," && line[i] !== "}" && line[i] !== "]") i++;
    return i;
  }
  let i = start + 1;
  let depth = 1;
  while (i < line.length && depth > 0) {
    const cur = line[i];
    if (cur === '"') {
      i = advanceString(line, i);
      continue;
    }
    if (cur === "{" || cur === "[") depth++;
    else if (cur === "}" || cur === "]") depth--;
    i++;
  }
  return i;
}

// Extract the raw JSON token for top-level "id" (last-key-wins) without JS integer rounding.
export function extractRawId(raw: string): string | undefined {
  let i = skipWs(raw, 0);
  if (raw[i] !== "{") return undefined;
  i = skipWs(raw, i + 1);
  let lastId: string | undefined;
  while (i < raw.length && raw[i] !== "}") {
    if (raw[i] !== '"') return undefined;
    const keyEnd = advanceString(raw, i);
    const key: unknown = JSON.parse(raw.slice(i, keyEnd));
    i = skipWs(raw, keyEnd);
    if (raw[i] !== ":") return undefined;
    const valStart = skipWs(raw, i + 1);
    const valEnd = advanceValue(raw, valStart);
    if (key === "id") lastId = raw.slice(valStart, valEnd).trim();
    i = skipWs(raw, valEnd);
    if (raw[i] === ",") i = skipWs(raw, i + 1);
  }
  return lastId;
}

export function invalidCwdReply(item: unknown, rawItem?: string): string {
  if (!hasRpcHeader(item) || item.method === "") return invalidRequestReply;
  if (!("id" in item)) return "";
  const rawId = rawItem !== undefined ? extractRawId(rawItem) : undefined;
  if (rawId !== undefined)
    return '{"jsonrpc":"2.0","id":' + rawId + ',"error":{"code":-32602,"message":"Invalid cwd"}}';
  return JSON.stringify({
    jsonrpc: "2.0",
    id: item.id,
    error: { code: -32602, message: "Invalid cwd" },
  });
}

export function isInvalidRequestHeader(request: Record<string, unknown>): boolean {
  if (request.jsonrpc !== "2.0") return false;
  if (request.method === "") return true;
  const methods = ["daemon.events", "daemon.hello", "daemon.health", "query", "mutate"];
  return (
    typeof request.method === "string" && methods.includes(request.method) && !hasRpcHeader(request)
  );
}

export function withCwd(context: string, cwd: string | undefined): string {
  if (cwd === undefined) return context;
  if (context === "null") return JSON.stringify({ cwd });
  return context.slice(0, -1) + ',"cwd":' + JSON.stringify(cwd) + "}";
}

function skipWs(line: string, start: number): number {
  let i = start;
  while (i < line.length) {
    const c = line.charCodeAt(i);
    if (c !== 32 && c !== 9 && c !== 10 && c !== 13) break;
    i++;
  }
  return i;
}

function advanceString(line: string, start: number): number {
  let i = start + 1;
  while (i < line.length) {
    const ch = line[i];
    if (ch === "\\") i += 2;
    else if (ch === '"') return i + 1;
    else i++;
  }
  return i;
}

// Slice top-level elements of a valid JSON array without re-serializing large integer IDs.
function splitJsonArray(line: string): string[] | undefined {
  let i = skipWs(line, 0);
  if (line[i] !== "[") return undefined;
  i = skipWs(line, i + 1);
  if (line[i] === "]") return [];
  const items: string[] = [];
  let start = i;
  let depth = 0;
  while (i < line.length) {
    const ch = line[i];
    if (ch === '"') {
      i = advanceString(line, i);
      continue;
    }
    if (ch === "[" || ch === "{") depth++;
    else if (ch === "}" || ch === "]") {
      if (depth === 0) {
        if (ch !== "]") return undefined;
        items.push(line.slice(start, i).trim());
        return items;
      }
      depth--;
    } else if (ch === "," && depth === 0) {
      items.push(line.slice(start, i).trim());
      start = i + 1;
    }
    i++;
  }
  return undefined;
}

export async function dispatchBatch(
  line: string,
  items: unknown[],
  context: string,
  socketCwd: string | undefined,
  dispatch: (line: string, batch: unknown) => Promise<string>,
  forceSplit = false,
): Promise<string> {
  const cwds: (string | undefined)[] = [];
  let hasSpecial = false;
  let mixed = false;
  for (const item of items) {
    if (!record(item) || isInvalidRequestHeader(item)) {
      hasSpecial = true;
      cwds.push(undefined);
      continue;
    }
    if (item.cwd !== undefined && !validCwd(item.cwd)) {
      hasSpecial = true;
      cwds.push(undefined);
      continue;
    }
    const itemCwd = validCwd(item.cwd) ? item.cwd : socketCwd;
    if (cwds.length > 0 && itemCwd !== cwds[0]) mixed = true;
    cwds.push(itemCwd);
  }
  if (!forceSplit && !hasSpecial && !mixed)
    return dispatch(withCwd(context, cwds[0]) + "\t" + line, items);
  if (guardedRequest(items))
    return batchError(
      line,
      -32000,
      "Cannot split a keyed batch; action: use one working directory and send the entire batch through Python",
    );
  const rawItems = splitJsonArray(line);
  if (rawItems === undefined || rawItems.length !== items.length)
    return dispatch(withCwd(context, cwds[0]) + "\t" + line, items);
  const replies = await Promise.all(
    items.map(async (item, i) => {
      if (!record(item) || isInvalidRequestHeader(item)) return invalidRequestReply;
      if (item.cwd !== undefined && !validCwd(item.cwd)) return invalidCwdReply(item, rawItems[i]);
      return dispatch(withCwd(context, cwds[i]) + "\t" + (rawItems[i] ?? ""), item);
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

// scriptc 0.5.2 rejects native emitters in events.once. An http.Server fits this too.
export function listening(server: import("node:net").Server): Promise<void> {
  return new Promise((resolve, reject) => {
    function done() {
      server.off("error", fail);
      resolve();
    }
    function fail(error: Error) {
      server.off("listening", done);
      reject(error);
    }
    server.once("listening", done);
    server.once("error", fail);
  });
}

export function batchError(raw: string, code: number, message: string): string {
  const errors: string[] = [];
  for (const item of splitJsonArray(raw) ?? []) {
    if (!hasRpcHeader(JSON.parse(item))) {
      errors.push(invalidRequestReply);
      continue;
    }
    const id = extractRawId(item);
    if (id !== undefined)
      errors.push(`{"jsonrpc":"2.0","id":${id},"error":${JSON.stringify({ code, message })}}`);
  }
  return errors.length ? "[" + errors.join(",") + "]" : "";
}
