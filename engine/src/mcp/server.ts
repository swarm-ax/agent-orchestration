import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";

import { record } from "../contracts.ts";
import { callTool, disabled, listTools, type Send } from "./tools.ts";

export const legacyVersions = ["2025-11-25", "2025-06-18"];
export const modernVersions = ["2026-07-28"];
const versionKey = "io.modelcontextprotocol/protocolVersion";
const serverKey = "io.modelcontextprotocol/serverInfo";
const cacheable = new Set(["tools/list", "server/discover"]);

export interface ServerOptions {
  send: Send;
  version: string;
  enabled: boolean;
  byteBudget: number;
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

function envelopeVersion(params: unknown): string | undefined {
  const meta = record(params) ? params._meta : undefined;
  const version = record(meta) ? meta[versionKey] : undefined;
  return typeof version === "string" ? version : undefined;
}

export function createHandler(
  options: ServerOptions,
): (line: string) => Promise<string | undefined> {
  const info = { name: "orch", version: options.version };
  const capabilities = { tools: {} };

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
      default:
        throw new RpcError(-32601, "Method not found");
    }
  }

  return async (line) => {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      return failure(null, new RpcError(-32700, "Parse error"));
    }
    const id = record(message) ? message.id : undefined;
    if (
      !record(message) ||
      message.jsonrpc !== "2.0" ||
      typeof message.method !== "string" ||
      (id !== undefined && typeof id !== "string" && typeof id !== "number")
    )
      return failure(null, new RpcError(-32600, "Invalid Request"));
    const { method, params } = message;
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
      if (!modern) return frame(id, { result });
      const cache = cacheable.has(method) ? { ttlMs: 0, cacheScope: "private" } : {};
      const stamped = { ...result, resultType: "complete", ...cache, _meta: { [serverKey]: info } };
      return frame(id, { result: stamped });
    } catch (error) {
      if (id === undefined) return undefined;
      return failure(
        id,
        error instanceof RpcError ? error : new RpcError(-32603, "Internal error"),
      );
    }
  };
}

export async function serveStdio(
  handle: (line: string) => Promise<string | undefined>,
  input: Readable,
  output: Writable,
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
  await Promise.allSettled(pending);
}
