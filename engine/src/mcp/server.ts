import type process from "node:process";
import { createInterface } from "node:readline";
import type { Readable } from "node:stream";

import { record } from "../contracts.ts";
import { guideScheme, guideTopics, readGuide } from "./guides.ts";
import { ToolInputError } from "./ops.ts";
import { fleetResource, readCall, resourceTemplates } from "./resources.ts";
import { callTool, disabled, listTools, type Send } from "./tools.ts";

const legacyVersions = ["2025-11-25", "2025-06-18"];
export const modernVersions = ["2026-07-28"];
const versionKey = "io.modelcontextprotocol/protocolVersion";
const serverKey = "io.modelcontextprotocol/serverInfo";
const cacheable = new Set([
  "tools/list",
  "server/discover",
  "resources/list",
  "resources/templates/list",
  "resources/read",
]);

export interface ServerOptions {
  send: Send;
  version: string;
  enabled: boolean;
  byteBudget: number;
  outputDir: string;
  subscribe?: boolean;
}

type Id = string | number | null;

class RpcError extends Error {
  readonly code: number;
  readonly data?: unknown;
  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

const frame = (id: Id, body: object): string => JSON.stringify({ jsonrpc: "2.0", id, ...body });
const failure = (id: Id, error: RpcError): string =>
  frame(id, { error: { code: error.code, message: error.message, data: error.data } });
const errorReply = (id: Id, error: RpcError): HandlerReply => ({
  body: failure(id, error),
  errorCode: error.code,
});
function requestFault(message: unknown, parseFailed: boolean): HandlerReply | undefined {
  if (parseFailed) return errorReply(null, new RpcError(-32700, "Parse error"));
  const id = record(message) ? message.id : undefined;
  if (
    !record(message) ||
    message.jsonrpc !== "2.0" ||
    typeof message.method !== "string" ||
    (id !== undefined && typeof id !== "string" && typeof id !== "number")
  )
    return errorReply(null, new RpcError(-32600, "Invalid Request"));
  return undefined;
}

function readGuideResource(uri: unknown): object {
  const topic =
    typeof uri === "string" && uri.startsWith(guideScheme) ? uri.slice(guideScheme.length) : "";
  try {
    return { uri, mimeType: "text/markdown", text: readGuide(topic) };
  } catch (error) {
    if (error instanceof ToolInputError) throw new RpcError(-32002, error.message, { uri });
    throw error;
  }
}

// A listen URI reads as the structuredContent of its orch_query op, through the same kill
// switch, dispatcher and byte budget as a tools/call; any other URI is a guide.
async function readResource(uri: unknown, options: ServerOptions): Promise<object> {
  const call = typeof uri === "string" ? readCall(uri) : undefined;
  if (call === undefined) return readGuideResource(uri);
  if ("refusal" in call) throw new RpcError(-32602, call.refusal, { uri });
  const result = options.enabled ? await callTool("orch_query", call.args, options) : disabled();
  return { uri, mimeType: "application/json", text: JSON.stringify(result.structuredContent) };
}

export function envelopeVersion(params: unknown): string | undefined {
  const meta = record(params) ? params._meta : undefined;
  const version = record(meta) ? meta[versionKey] : undefined;
  return typeof version === "string" ? version : undefined;
}

export interface HandlerReply {
  body: string;
  errorCode: number | undefined;
}

export function createParsedHandler(
  options: ServerOptions,
): (message: unknown, parseFailed?: boolean) => Promise<HandlerReply | undefined> {
  const info = { name: "orch", version: options.version };
  const resources = options.subscribe === true ? { subscribe: true } : {};
  const capabilities = { tools: { listChanged: true }, resources };

  async function route(method: string, params: unknown): Promise<object> {
    const asked = record(params) ? params.protocolVersion : undefined;
    switch (method) {
      case "initialize":
        return {
          protocolVersion: legacyVersions.find((version) => version === asked) ?? legacyVersions[0],
          capabilities,
          serverInfo: info,
        };
      case "server/discover":
        return { supportedVersions: modernVersions, capabilities };
      case "ping":
        return {};
      case "tools/list":
        return { tools: options.enabled ? listTools() : [] };
      case "tools/call":
        if (!record(params) || typeof params.name !== "string")
          throw new RpcError(-32602, "Invalid params: pass name and arguments");
        if (!options.enabled) return disabled();
        return callTool(params.name, params.arguments ?? {}, options);
      case "resources/list":
        return {
          resources: [
            ...guideTopics().map((topic) => ({
              uri: guideScheme + topic,
              name: topic,
              mimeType: "text/markdown",
            })),
            fleetResource,
          ],
        };
      case "resources/templates/list":
        return {
          resourceTemplates: [
            { uriTemplate: guideScheme + "{topic}", name: "guide", mimeType: "text/markdown" },
            ...resourceTemplates,
          ],
        };
      case "resources/read":
        return { contents: [await readResource(record(params) ? params.uri : undefined, options)] };
      default:
        throw new RpcError(-32601, "Method not found");
    }
  }

  return async (message, parseFailed = false) => {
    const bad = requestFault(message, parseFailed);
    if (bad !== undefined) return bad;
    const req = message as Record<string, unknown>;
    const id = req.id as Id | undefined;
    const method = req.method as string;
    const params = req.params;
    const asked = envelopeVersion(params);
    const modern = asked !== undefined || method === "server/discover";
    try {
      if (asked !== undefined && !modernVersions.includes(asked))
        throw new RpcError(-32022, "Unsupported protocol version", {
          supported: modernVersions,
          requested: asked,
        });
      const result = await route(method, params);
      if (id === undefined) return undefined;
      if (!modern) return { body: frame(id, { result }), errorCode: undefined };
      const cache = cacheable.has(method) ? { ttlMs: 0, cacheScope: "private" } : {};
      const stamped = { ...result, resultType: "complete", ...cache, _meta: { [serverKey]: info } };
      return { body: frame(id, { result: stamped }), errorCode: undefined };
    } catch (error) {
      if (id === undefined) return undefined;
      const fault = error instanceof RpcError ? error : new RpcError(-32603, "Internal error");
      const missing = modern && fault.code === -32002;
      return errorReply(id, missing ? new RpcError(-32602, fault.message, fault.data) : fault);
    }
  };
}

export function createHandler(
  options: ServerOptions,
): (line: string) => Promise<string | undefined> {
  const handle = createParsedHandler(options);
  return async (line) => {
    let message: unknown;
    let parseFailed = false;
    try {
      message = JSON.parse(line);
    } catch {
      parseFailed = true;
    }
    return (await handle(message, parseFailed))?.body;
  };
}

export async function serveStdio(
  handle: (line: string) => Promise<string | undefined>,
  input: Readable | typeof process.stdin,
  output: NodeJS.WritableStream,
): Promise<void> {
  const pending = new Set<Promise<void>>();
  const lines = createInterface({ input, crlfDelay: Infinity });
  lines.on("line", (line) => {
    if (line.trim() === "") return;
    const work = handle(line).then((reply) => {
      if (reply !== undefined) output.write(reply + "\n");
    });
    pending.add(work);
    void work.finally(() => pending.delete(work));
  });
  await new Promise<void>((resolve) => lines.once("close", resolve));
  await Promise.allSettled(Array.from(pending));
}
