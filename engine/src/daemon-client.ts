import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  openSync,
  unlinkSync,
  writeSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import { createConnection, type Socket } from "node:net";
import { dirname, join } from "node:path";
import process from "node:process";

import { assets } from "./assets-path.ts";
import { daemonReply, record, isRpcResponse } from "./contracts.ts";
import {
  batchError,
  extractRawId,
  hasRpcHeader,
  maxRequest,
  FrameOverflow,
} from "./daemon-frames.ts";
import { interpreter, interpreterId, socketPath } from "./daemon-path.ts";
import { isServiceRpc } from "./daemon-services-rpc.ts";

export { socketPath };
export const runtimePath = (path: string): string => join(dirname(path), "orchd.runtime.json");
export function directoryId(path: string): string {
  const stat = statSync(path, { bigint: true });
  return `${stat.dev}:${stat.ino}`;
}

type Identity = {
  engine_root: string;
  engine_id: string;
  scripts_id: string;
  engine_version: string;
};

export function checkoutIdentity(root: string, requireScripts = true): Identity {
  const engine_root = realpathSync(root);
  const scriptsRoot = join(engine_root, "../skills/agent-orchestration/scripts");
  const engine_version = readFileSync(join(scriptsRoot, "../SKILL.md"), "utf8")
    .split('version: "')[1]
    ?.split('"')[0];
  if (engine_version === undefined || engine_version === "")
    throw new Error("Missing engine version");
  return {
    engine_root,
    engine_id: directoryId(engine_root),
    scripts_id: directoryId(
      requireScripts || existsSync(scriptsRoot) ? scriptsRoot : dirname(scriptsRoot),
    ),
    engine_version,
  };
}

// Observe creation permissions without changing the process-wide mask.
function creationMode(path: string): number {
  if (process.platform === "linux") {
    const mask = readFileSync("/proc/self/status", "utf8").split("Umask:")[1]?.split("\n")[0];
    if (mask !== undefined) return 0o777 & ~Number.parseInt(mask.trim(), 8);
  }
  const probe = path + "." + randomUUID();
  const fd = openSync(probe, "wx", 0o777);
  try {
    unlinkSync(probe);
    return fstatSync(fd).mode & 0o777;
  } finally {
    closeSync(fd);
  }
}

function countFallback(path: string): void {
  const fd = openSync(path + ".fallbacks", constants.O_CREAT | constants.O_WRONLY, 0o600);
  try {
    const offset = fstatSync(fd).size;
    if (offset < 65535) writeSync(fd, "1", offset);
  } finally {
    closeSync(fd);
  }
}

function hello(path: string, identity: Identity): string {
  const greeting = JSON.stringify({
    jsonrpc: "2.0",
    id: 0,
    method: "daemon.hello",
    ...identity,
    cwd: process.cwd(),
    python: interpreterId(interpreter()),
    context: { env: process.env, umask: 0o777 ^ creationMode(path) },
    assets: assets(),
  });
  if (Buffer.byteLength(greeting) > maxRequest) throw new FrameOverflow();
  return greeting;
}

function serviceReply(value: unknown): value is Record<string, unknown> {
  return record(value) && value.jsonrpc === "2.0" && "result" in value && !("error" in value);
}

function validBatchReply(request: unknown[], reply: unknown): boolean {
  if (!Array.isArray(reply) || reply.length === 0) return false;
  const serviceIds = new Set(
    request
      .filter(isServiceRpc)
      .filter((item) => Object.hasOwn(item, "id"))
      .map((item) => item.id),
  );
  return reply.every(
    (item: unknown) => isRpcResponse(item) || (serviceReply(item) && serviceIds.has(item.id)),
  );
}

export function validReply(raw: string, line: string): boolean {
  const request: unknown = JSON.parse(raw);
  if (line === "")
    return Array.isArray(request)
      ? request.length > 0 &&
          request.every((item: unknown) => hasRpcHeader(item) && !("id" in item))
      : hasRpcHeader(request) && !("id" in request);
  const reply: unknown = JSON.parse(line);
  if (Array.isArray(request) && request.length > 0) return validBatchReply(request, reply);
  if (!hasRpcHeader(request))
    return (
      isRpcResponse(reply) && reply.id === null && "error" in reply && reply.error.code === -32600
    );
  return (
    record(reply) &&
    (isRpcResponse(reply) ||
      daemonReply(reply) ||
      (isServiceRpc(request) && serviceReply(reply))) &&
    reply.id === (request.id ?? null)
  );
}

export function singleLine(raw: string): string {
  return raw.replaceAll("\n", " ").replaceAll("\r", " ");
}

export const deadlineMs = 5000;

function checkHandshake(line: string, identity: Identity): boolean {
  const handshake: unknown = JSON.parse(line);
  if (
    !record(handshake) ||
    handshake.id !== 0 ||
    handshake.jsonrpc !== "2.0" ||
    !record(handshake.result) ||
    handshake.result.engine_version !== identity.engine_version ||
    handshake.result.engine_id !== identity.engine_id ||
    handshake.result.scripts_id !== identity.scripts_id ||
    handshake.result.engine_root !== identity.engine_root
  )
    throw new Error("Handshake failed");
  return handshake.result.ts_backend === true;
}

function mutationFailure(raw: string): string | undefined {
  const request: unknown = JSON.parse(raw);
  const items: unknown[] = Array.isArray(request) ? request : [request];
  if (!items.some((item) => hasRpcHeader(item) && item.method === "mutate")) return undefined;
  const message =
    "Mutation outcome unknown after lost daemon reply; action: inspect state before retrying";
  const id = extractRawId(raw);
  const error = Array.isArray(request)
    ? batchError(raw, -32000, message)
    : id === undefined
      ? ""
      : `{"jsonrpc":"2.0","id":${id},"error":${JSON.stringify({ code: -32000, message })}}`;
  return error === "" ? "" : error + "\n";
}

function receive(
  client: Socket,
  raw: string,
  greeting: string,
  identity: Identity,
  timeout: number,
): Promise<string | undefined> {
  return new Promise((resolve) => {
    // Wait for the backend identity before sending writes. A failed hello is
    // still safe to recover locally, even when the daemon never replies.
    const failure = mutationFailure(raw);
    let uncertain: string | undefined;
    const timer = setTimeout(() => finish(undefined), timeout);
    function finish(reply: string | undefined): void {
      clearTimeout(timer);
      resolve(reply ?? uncertain);
    }
    const parts: Buffer[] = [];
    let greeted = false;
    client.on("data", (chunk: Buffer) => {
      try {
        let start = 0;
        while (start < chunk.length) {
          const end = chunk.indexOf(10, start);
          const part = chunk.subarray(start, end < 0 ? chunk.length : end);
          parts.push(part);
          if (end < 0) return;
          const line = (parts.length === 1 ? part : Buffer.concat(parts)).toString("utf8");
          parts.length = 0;
          if (greeted) {
            finish(validReply(raw, line) ? (line === "" ? "" : line + "\n") : undefined);
            return;
          }
          const ts = checkHandshake(line, identity);
          if (failure !== undefined) {
            if (ts) uncertain = failure;
            client.write(singleLine(raw) + "\n");
          }
          greeted = true;
          start = end + 1;
        }
      } catch {
        finish(undefined);
      }
    });
    client.on("error", () => finish(undefined));
    client.on("end", () => finish(undefined));
    client.on("close", () => finish(undefined));
    try {
      client.write(greeting + "\n" + (failure === undefined ? singleLine(raw) + "\n" : ""));
    } catch {
      finish(undefined);
    }
  });
}

export async function remote(
  raw: string,
  identity: Identity,
  connect?: (path: string) => Socket,
  timeout = deadlineMs,
): Promise<string | undefined> {
  let socket: Socket | undefined;
  let path: string | undefined;
  try {
    path = socketPath();
    if (Buffer.byteLength(raw) > maxRequest) throw new FrameOverflow();
    const greeting = hello(path, identity);
    socket = connect === undefined ? createConnection(path) : connect(path);
    const reply = await receive(socket, raw, greeting, identity, timeout);
    if (reply !== undefined) return reply;
  } catch {
    // Transport failures share the same direct dispatch path.
  } finally {
    socket?.destroy();
  }
  if (path !== undefined) {
    try {
      countFallback(path);
    } catch {
      /* A read-only runtime directory must not prevent local dispatch. */
    }
  }
  return undefined;
}
