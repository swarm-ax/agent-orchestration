import { Buffer } from "node:buffer";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { Socket } from "node:net";
import process from "node:process";

import { record } from "./contracts.ts";
import {
  deadlineMs,
  singleLine,
  validReply,
  engineRoot,
  engineVersion,
} from "./daemon-checkout.ts";
import { maxRequest, oversizeReply } from "./daemon-frames.ts";

type EventBus = import("./daemon-events.ts").EventBus;
type Handle = (
  line: string,
  context: string,
  skew: boolean,
  request: undefined,
  signal: AbortSignal,
  budget: number,
) => Promise<string>;

// Listen streams outlive the per-request deadline; the deadline timer skips them.
const streams = new WeakSet<ServerResponse>();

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

async function body(req: IncomingMessage): Promise<Buffer | undefined> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    if (!Buffer.isBuffer(chunk)) throw new Error("Expected binary stream");
    bytes += chunk.length;
    if (bytes > maxRequest) return undefined;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, bytes);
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
) {
  const { serveMcp, transportEnabled } = await import("./mcp/http.ts");
  if (!transportEnabled(process.env)) {
    res
      .writeHead(404, { "Content-Type": "text/plain", Connection: "close" })
      .end("action: unset AO_MCP_TRANSPORT=stdio to serve MCP over HTTP\n");
    return;
  }
  const closed = new AbortController();
  res.once("close", () => closed.abort());
  const { keyed } = await import("./daemon-rpc.ts");
  const { pythonSend } = await import("./mcp/proxy.ts");
  const send = async (request: unknown): Promise<unknown> => {
    const left = deadline - performance.now();
    if (closed.signal.aborted || left <= 0) throw new Error("closed");
    const safe =
      record(request) && (request.method === "query" || (keyed(request) && hasKey(request)));
    if (!safe) return pythonSend(left)(request);
    const line = JSON.stringify(request);
    const out = await respond(line, "null", false, undefined, closed.signal, left);
    return out === "" ? {} : JSON.parse(out);
  };
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    res
      .writeHead(400, { "Content-Type": "application/json", Connection: "close" })
      .end('{"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":"Parse error"}}\n');
    return;
  }
  const { openListen } = await import("./mcp/listen.ts");
  if (res.destroyed) return;
  const listen = (request: Record<string, unknown>) => openListen(res, request, bus, process.env);
  const reply = await serveMcp(req.headers, text, send, process.env, engineVersion, listen);
  if (reply === undefined) {
    streams.add(res);
    return;
  }
  const type = { "Content-Type": "application/json" };
  res.writeHead(reply.status, reply.body === "" ? {} : type).end(reply.body);
}

async function answer(
  req: IncomingMessage,
  res: ServerResponse,
  expected: Buffer,
  current: () => boolean,
  respond: Handle,
  isClosing: () => boolean,
  bus: EventBus,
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
  if (res.destroyed || !current()) return;
  if (modern) {
    await mcp(req, res, bytes, respond, deadline, bus);
    return;
  }
  const versions = req.headersDistinct["x-orch-client-version"];
  const skew = versions?.length !== 1 || versions[0] !== engineVersion;
  let raw: string;
  try {
    raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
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
  current: () => boolean,
  respond: Handle,
  bus: EventBus,
): Promise<void> {
  const token = randomBytes(32).toString("hex");
  const expected = Buffer.from("Bearer " + token);
  const sockets = new Set<Socket>();
  let closing = false;
  const server = createServer(
    { headersTimeout: deadlineMs, requestTimeout: deadlineMs, connectionsCheckingInterval: 250 },
    (req, res) => {
      const deadline = setTimeout(() => streams.has(res) || res.destroy(), deadlineMs);
      res.once("close", () => clearTimeout(deadline));
      void answer(req, res, expected, current, respond, () => closing, bus).catch(() => {
        if (!res.destroyed) res.writeHead(502, { Connection: "close" }).end();
      });
    },
  );
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  server.keepAliveTimeout = deadlineMs;
  server.setTimeout(deadlineMs);
  server.listen(port, "127.0.0.1");
  try {
    await once(server, "listening");
    if (signal.aborted) return;
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("Missing HTTP address");
    const schema = readFileSync(engineRoot + "/contracts/wire-v1.json");
    const data = {
      pid: process.pid,
      engine_version: engineVersion,
      skill_version: engineVersion,
      schema_hash: createHash("sha256").update(schema).digest("hex"),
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
          for (const socket of sockets) socket.destroy();
          server.closeAllConnections();
        });
        rmSync(runtime, { force: true });
      },
      { once: true },
    );
  } catch (error) {
    closing = true;
    server.close();
    for (const socket of sockets) socket.destroy();
    server.closeAllConnections();
    throw error;
  } finally {
    if (signal.aborted) server.close();
  }
}
