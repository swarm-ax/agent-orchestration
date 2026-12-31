import { Buffer } from "node:buffer";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import process from "node:process";

import { record } from "./contracts.ts";
import { deadlineMs, singleLine, validReply, engineVersion } from "./daemon-checkout.ts";
import { listening, maxRequest, oversizeReply } from "./daemon-frames.ts";
import { engineFile } from "./engine-paths.ts";

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

// The bundle build puts the SHA-256 of contracts/wire-v1.json here: the skill does not ship it.
const EMBEDDED_SCHEMA_HASH: string = "";
const schemaHash = (): string =>
  EMBEDDED_SCHEMA_HASH ||
  createHash("sha256")
    .update(readFileSync(engineFile("contracts/wire-v1.json")))
    .digest("hex");

type EventBus = import("./daemon-events.ts").EventBus;
type Python = () => string | undefined;
type CachedMod<T> = {
  value: T | undefined;
  pending: Promise<T> | undefined;
  load: () => Promise<T>;
};
function cachedMod<T>(load: () => Promise<T>): CachedMod<T> {
  return { value: undefined, pending: undefined, load };
}
function loadMod<T>(slot: CachedMod<T>): Promise<T> {
  if (slot.pending !== undefined) return slot.pending;
  const pending = slot.load().then((mod) => {
    slot.value = mod;
    return mod;
  });
  slot.pending = pending;
  void pending.catch(() => {
    if (slot.pending === pending) slot.pending = undefined;
  });
  return pending;
}
const httpModSlot = cachedMod(() => import("./mcp/http.ts"));
const rpcModSlot = cachedMod(() => import("./daemon-rpc.ts"));
const proxyModSlot = cachedMod(() => import("./mcp/proxy.ts"));
const listenModSlot = cachedMod(() => import("./mcp/listen.ts"));
type Handle = (
  line: string,
  context: string,
  skew: boolean,
  request: undefined,
  signal: AbortSignal,
  budget: number,
) => Promise<string>;

// Listen streams outlive the per-request deadline; the deadline timer skips them.
type Stream = { open: boolean };

function expireAfter(stream: Stream, expire: () => void, ms: number): NodeJS.Timeout {
  return setTimeout(() => {
    if (!stream.open) expire();
  }, ms);
}

function loopback(req: IncomingMessage): boolean {
  const fields = req.headersDistinct;
  const host = fields.host?.[0];
  const port = req.socket.localPort;
  if (fields.host?.length !== 1 || (host !== "127.0.0.1:" + port && host !== "localhost:" + port))
    return false;
  return !fields.origin || (fields.origin.length === 1 && fields.origin[0] === "http://" + host);
}

function bearer(req: IncomingMessage, expected: Buffer): boolean {
  const fields = req.headersDistinct;
  if (fields.authorization?.length !== 1) return false;
  const supplied = Buffer.from(fields.authorization[0] ?? "");
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

function body(req: IncomingMessage): Promise<Buffer | undefined> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    function detach() {
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onError);
      req.off("close", onClose);
    }
    function onData(chunk: Buffer) {
      bytes += chunk.length;
      if (bytes <= maxRequest) {
        chunks.push(chunk);
        return;
      }
      // Leave the rest unread, so an oversized upload meets backpressure while 413 is sent.
      detach();
      req.pause();
      resolve(undefined);
    }
    function onEnd() {
      detach();
      resolve(Buffer.concat(chunks, bytes));
    }
    function onError(error: Error) {
      detach();
      reject(error);
    }
    function onClose() {
      onError(new Error("Request closed before its body ended"));
    }
    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
    req.on("close", onClose);
  });
}

function validReplyObject(res: unknown): boolean {
  if (!record(res) || res.jsonrpc !== "2.0") return false;
  if ("result" in res && "error" in res) return false;
  if ("error" in res)
    return (
      record(res.error) && Number.isInteger(res.error.code) && typeof res.error.message === "string"
    );
  return true;
}

function isInvalidRpcErrorReply(res: unknown): boolean {
  return (
    record(res) &&
    res.jsonrpc === "2.0" &&
    res.id === null &&
    !("result" in res) &&
    record(res.error) &&
    (res.error.code === -32600 || res.error.code === -32700) &&
    typeof res.error.message === "string"
  );
}

function validHttpReply(raw: string, reply: string): boolean {
  if (reply === "") return validReply(raw, reply);
  const res: unknown = JSON.parse(reply);
  const items = Array.isArray(res) ? res : [res];
  if (!items.every(validReplyObject)) return false;
  if (validReply(raw, reply)) return true;
  return isInvalidRpcErrorReply(res);
}

function hasKey(request: Record<string, unknown>): boolean {
  const params = request.params;
  const argv = record(params) && Array.isArray(params.argv) ? params.argv : [];
  return argv.some(
    (arg: unknown) =>
      typeof arg === "string" && arg.startsWith("--idempotency-key=") && arg.length > 18,
  );
}

async function mcp(
  req: IncomingMessage,
  res: ServerResponse,
  bytes: Buffer,
  respond: Handle,
  deadline: number,
  bus: EventBus,
  stream: Stream,
  python: Python,
) {
  const { serveMcp, transportEnabled } = httpModSlot.value ?? (await loadMod(httpModSlot));
  if (!transportEnabled(process.env)) {
    res
      .writeHead(404, { "Content-Type": "text/plain", Connection: "close" })
      .end("action: unset AO_MCP_TRANSPORT=stdio to serve MCP over HTTP\n");
    return;
  }
  const closed = new AbortController();
  res.once("close", () => closed.abort());
  const { keyed } = rpcModSlot.value ?? (await loadMod(rpcModSlot));
  const { canForwardToDaemon, transportSend } = proxyModSlot.value ?? (await loadMod(proxyModSlot));
  const send = async (request: unknown): Promise<unknown> => {
    const left = deadline - performance.now();
    if (closed.signal.aborted || left <= 0) throw new Error("closed");
    const safe =
      record(request) && (request.method === "query" || (keyed(request) && hasKey(request)));
    if (!safe || !canForwardToDaemon(request, process.env))
      return transportSend(left, process.env, python)(request);
    const line = JSON.stringify(request);
    const out = await respond(line, "null", false, undefined, closed.signal, left);
    return out === "" ? {} : JSON.parse(out);
  };
  let text: string;
  try {
    text = utf8.decode(bytes);
  } catch {
    res
      .writeHead(400, { "Content-Type": "application/json", Connection: "close" })
      .end('{"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":"Parse error"}}\n');
    return;
  }
  const { openListen } = listenModSlot.value ?? (await loadMod(listenModSlot));
  if (res.destroyed) return;
  const listen = (request: Record<string, unknown>) => openListen(res, request, bus, process.env);
  const reply = await serveMcp(req.headers, text, send, process.env, engineVersion, listen);
  if (reply === undefined) {
    stream.open = true;
    return;
  }
  if (reply.body === "") res.writeHead(reply.status).end();
  else res.writeHead(reply.status, { "Content-Type": "application/json" }).end(reply.body);
}

async function answer(
  req: IncomingMessage,
  res: ServerResponse,
  expected: Buffer,
  current: (cached?: boolean) => boolean,
  respond: Handle,
  isClosing: () => boolean,
  bus: EventBus,
  stream: Stream,
  python: Python,
) {
  const deadline = performance.now() + deadlineMs;
  const modern = req.headers["mcp-method"] !== undefined;
  const known = bearer(req, expected);
  if (req.method !== "POST" || req.url !== "/mcp" || !loopback(req) || (!known && !modern)) {
    res.writeHead(403, { Connection: "close" }).end();
    return;
  }
  if (!known) {
    res.writeHead(401, { "WWW-Authenticate": "Bearer", Connection: "close" }).end();
    return;
  }
  const bytes = await body(req);
  if (bytes === undefined) {
    res
      .writeHead(413, { "Content-Type": "application/json", Connection: "close" })
      .end(oversizeReply);
    return;
  }
  if (res.destroyed || !current(modern)) return;
  if (modern) {
    await mcp(req, res, bytes, respond, deadline, bus, stream, python);
    return;
  }
  const versions = req.headersDistinct["x-orch-client-version"];
  const skew = versions?.length !== 1 || versions[0] !== engineVersion;
  let raw: string;
  try {
    raw = utf8.decode(bytes);
    JSON.parse(raw);
  } catch {
    res
      .writeHead(400, { "Content-Type": "application/json", Connection: "close" })
      .end('{"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":"Parse error"}}\n');
    return;
  }
  const closed = new AbortController();
  res.once("close", () => closed.abort());
  const reply = await respond(
    singleLine(raw),
    "null",
    skew,
    undefined,
    closed.signal,
    deadline - performance.now(),
  );
  if (!skew && !validHttpReply(raw, reply)) throw new Error("Invalid dispatcher reply");
  if (isClosing()) res.setHeader("Connection", "close");
  if (reply === "") res.writeHead(202).end();
  else res.writeHead(200, { "Content-Type": "application/json" }).end(reply + "\n");
}

export async function startHttp(
  port: number,
  path: string,
  runtime: string,
  signal: AbortSignal,
  current: (cached?: boolean) => boolean,
  respond: Handle,
  bus: EventBus,
  python: Python,
): Promise<void> {
  const token = randomBytes(32).toString("hex");
  const expected = Buffer.from("Bearer " + token);
  const sockets = new Map<number, () => void>();
  let accepted = 0;
  let closing = false;
  const server = createServer(
    { headersTimeout: deadlineMs, requestTimeout: deadlineMs, connectionsCheckingInterval: 250 },
    (req, res) => {
      const stream: Stream = { open: false };
      const deadline = expireAfter(stream, () => res.destroy(), deadlineMs);
      res.once("close", () => clearTimeout(deadline));
      const serving = answer(
        req,
        res,
        expected,
        current,
        respond,
        () => closing,
        bus,
        stream,
        python,
      );
      void serving.catch(() => {
        if (res.destroyed || res.writableEnded) return;
        // A second writeHead would throw and take the daemon down, so cut a started reply.
        if (res.headersSent) res.destroy();
        else res.writeHead(502, { Connection: "close" }).end();
      });
    },
  );
  server.on("connection", (socket) => {
    const id = accepted++;
    sockets.set(id, () => {
      socket.destroy();
    });
    socket.once("close", () => sockets.delete(id));
  });
  server.keepAliveTimeout = deadlineMs;
  server.setTimeout(deadlineMs);
  server.listen(port, "127.0.0.1");
  try {
    await listening(server);
    if (signal.aborted) return;
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("Missing HTTP address");
    const data = {
      pid: process.pid,
      engine_version: engineVersion,
      skill_version: engineVersion,
      schema_hash: schemaHash(),
      uds_path: path,
      http_url: "http://127.0.0.1:" + address.port + "/mcp",
      token,
      started_at: new Date().toISOString(),
    };
    const temp = runtime + ".tmp";
    try {
      writeFileSync(temp, JSON.stringify(data) + "\n", { mode: 0o600, flag: "wx" });
      renameSync(temp, runtime);
    } finally {
      rmSync(temp, { force: true });
    }
    signal.addEventListener(
      "abort",
      () => {
        closing = true;
        server.close();
        server.closeIdleConnections();
        setImmediate(() => {
          for (const destroy of sockets.values()) destroy();
          server.closeAllConnections();
        });
        rmSync(runtime, { force: true });
      },
      { once: true },
    );
  } catch (error) {
    closing = true;
    server.close();
    for (const destroy of sockets.values()) destroy();
    server.closeAllConnections();
    throw error;
  } finally {
    if (signal.aborted) server.close();
  }
}
