import { Buffer } from "node:buffer";
import type { IncomingHttpHeaders } from "node:http";

import { record } from "../contracts.ts";
import { outputDirectory, setting } from "./entry.ts";
import { createParsedHandler, envelopeVersion, modernVersions } from "./server.ts";
import type { Send } from "./tools.ts";

const headerMismatch = -32020;
const invalidRequest = JSON.stringify({
  jsonrpc: "2.0",
  id: null,
  error: { code: -32600, message: "Invalid Request: requests carry an id" },
});
const malformed = JSON.stringify({
  jsonrpc: "2.0",
  id: null,
  error: { code: -32600, message: "Invalid Request" },
});
const statusByCode: Record<number, number> = {
  [-32700]: 400,
  [-32600]: 400,
  [-32601]: 404,
  [-32022]: 400,
};
const nameField: Record<string, string> = {
  "tools/call": "name",
  "prompts/get": "name",
  "resources/read": "uri",
};

export interface HttpReply {
  status: number;
  body: string;
}

function single(value: string | string[] | undefined): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function mismatch(raw: unknown, detail: string): HttpReply {
  const id =
    record(raw) && (typeof raw.id === "string" || typeof raw.id === "number") ? raw.id : null;
  const error = { code: headerMismatch, message: `Header mismatch: ${detail}` };
  return { status: 400, body: JSON.stringify({ jsonrpc: "2.0", id, error }) };
}

function decoded(value: string | undefined): string | undefined {
  const open = "=?base64?";
  if (value === undefined || !value.startsWith(open) || !value.endsWith("?=")) return value;
  return Buffer.from(value.slice(open.length, -2), "base64").toString("utf8");
}

function headerFault(headers: IncomingHttpHeaders, message: unknown): string | undefined {
  if (!record(message) || typeof message.method !== "string") return undefined;
  const { method, params } = message;
  if (single(headers["mcp-method"]) !== method)
    return "Mcp-Method does not match the request method";
  const field = Object.hasOwn(nameField, method) ? nameField[method] : undefined;
  const wanted = field !== undefined && record(params) ? params[field] : undefined;
  if (typeof wanted === "string" && decoded(single(headers["mcp-name"])) !== wanted)
    return "Mcp-Name does not match the request";
  const announced = single(headers["mcp-protocol-version"]);
  if (method === "server/discover")
    return announced === undefined || modernVersions.includes(announced)
      ? undefined
      : "MCP-Protocol-Version is not a supported version";
  if (message.id === undefined) return undefined;
  const claimed = envelopeVersion(params);
  if (claimed === undefined || announced !== claimed)
    return "MCP-Protocol-Version does not match the request";
  return undefined;
}

export function transportEnabled(env: NodeJS.ProcessEnv): boolean {
  return env.AO_MCP_TRANSPORT !== "stdio";
}

// Streams a subscriptions/listen request itself (undefined) or answers it with an error reply.
type Listen = (request: Record<string, unknown>) => HttpReply | undefined;

type CachedConfig = {
  key: string;
  enabled: boolean;
  byteBudget: number;
  outputDir: string;
};
let configCache: CachedConfig | undefined;

function resolvedConfig(env: NodeJS.ProcessEnv): CachedConfig {
  const aoMcp = env.AO_MCP ?? "";
  const rawBudget = env.AO_MCP_BYTE_BUDGET ?? "";
  const rawOut = env.AO_MCP_OUTPUT_DIR ?? "";
  const rawState = env.XDG_STATE_HOME ?? "";
  const key = `${aoMcp}\0${rawBudget}\0${rawOut}\0${rawState}`;
  if (configCache?.key === key) return configCache;
  const loaded: CachedConfig = {
    key,
    enabled: aoMcp !== "0",
    byteBudget: setting(env, "AO_MCP_BYTE_BUDGET"),
    outputDir: outputDirectory(env),
  };
  configCache = loaded;
  return loaded;
}

export async function serveMcp(
  headers: IncomingHttpHeaders,
  raw: string,
  send: Send,
  env: NodeJS.ProcessEnv,
  version: string,
  listen?: Listen,
): Promise<HttpReply | undefined> {
  let message: unknown;
  let parseFailed = false;
  try {
    message = JSON.parse(raw);
  } catch {
    parseFailed = true;
  }
  const fault = parseFailed ? undefined : headerFault(headers, message);
  if (fault !== undefined) return mismatch(message, fault);
  if (
    !parseFailed &&
    record(message) &&
    message.id === undefined &&
    !(typeof message.method === "string" && message.method.startsWith("notifications/"))
  )
    return { status: 400, body: invalidRequest };
  if (
    !parseFailed &&
    listen !== undefined &&
    record(message) &&
    message.method === "subscriptions/listen"
  )
    return message.jsonrpc === "2.0" ? listen(message) : { status: 400, body: malformed };
  const cfg = resolvedConfig(env);
  const handle = createParsedHandler({
    send,
    version,
    enabled: cfg.enabled,
    byteBudget: cfg.byteBudget,
    outputDir: cfg.outputDir,
    subscribe: listen !== undefined,
  });
  const reply = await handle(message, parseFailed);
  if (reply === undefined) return { status: 202, body: "" };
  const status = reply.errorCode !== undefined ? (statusByCode[reply.errorCode] ?? 200) : 200;
  return { status, body: reply.body + "\n" };
}
