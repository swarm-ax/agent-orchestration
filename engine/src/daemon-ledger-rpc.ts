import { createHash } from "node:crypto";
import { join } from "node:path";

import { record } from "./contracts.ts";
import { invalidRequestReply } from "./daemon-frames.ts";
import { DaemonLedgerSessions, type LedgerQueryParams } from "./daemon-ledger-session.ts";
import type { Boot } from "./index-store/boot.ts";
import type { Manifest } from "./index-store/cursor.ts";
import { manifest as parseManifest } from "./index-store/wire.ts";

export { DaemonLedgerSessions };

const METHODS = new Set(["daemon.ledger.ref", "daemon.ledger.usage", "daemon.ledger.close"]);

class InvalidParams extends Error {}

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

function assertKeys(obj: Record<string, unknown>, allowed: readonly string[]): void {
  if (Object.keys(obj).some((key) => !allowed.includes(key)))
    throw new InvalidParams("Unknown parameter");
}

function parsePath(value: unknown, label: string): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > 4096 ||
    !value.startsWith("/") ||
    !value.isWellFormed() ||
    value.includes("\0") ||
    value.split("/").includes("..")
  )
    throw new InvalidParams(`Invalid ${label}`);
  return value;
}

function parseText(value: unknown, label: string, max = 512): string {
  if (
    typeof value !== "string" ||
    value.length > max ||
    !value.isWellFormed() ||
    value.includes("\0") ||
    Buffer.from(value).toString("utf8") !== value
  )
    throw new InvalidParams(`Invalid ${label}`);
  return value;
}

function parseKeys(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || value.length > 1024) throw new InvalidParams(`Invalid ${label}`);
  return value.map((item) => parseText(item, label));
}

function parseBoot(value: unknown): Boot {
  if (!record(value)) throw new InvalidParams("Invalid boot");
  assertKeys(value, ["kind", "value"]);
  const kind = parseText(value.kind, "boot.kind", 128);
  const val = parseText(value.value, "boot.value", 128);
  if (kind.length === 0 || val.length === 0) throw new InvalidParams("Invalid boot");
  return { kind, value: val };
}

function parseFiles(value: unknown): Manifest {
  if (!Array.isArray(value) || value.length > 256) throw new InvalidParams("Invalid files");
  let parsed: Manifest;
  try {
    parsed = parseManifest(value);
  } catch {
    throw new InvalidParams("Invalid files");
  }
  for (const file of parsed) {
    if (file.size < 0) throw new InvalidParams("Invalid files");
    parseText(file.dev, "files.dev", 64);
    parseText(file.ino, "files.ino", 64);
    parseText(file.stamp, "files.stamp", 128);
  }
  return parsed;
}

function resolveCacheDir(ledger: string, value: unknown, env: NodeJS.ProcessEnv): string {
  const hash = sha256(ledger);
  if (value === undefined) {
    const xdg = env.XDG_CACHE_HOME;
    const base = xdg !== undefined && xdg !== "" ? xdg : join(env.HOME ?? "/", ".cache");
    return join(base, "agent-orchestration", "ledger", hash, "v1");
  }
  const cacheDir = parsePath(value, "cache_dir");
  if (!cacheDir.endsWith(`/agent-orchestration/ledger/${hash}/v1`))
    throw new InvalidParams("Invalid cache_dir");
  return cacheDir;
}

function parseCommon(params: Record<string, unknown>, env: NodeJS.ProcessEnv): LedgerQueryParams {
  const ledger = parsePath(params.ledger, "ledger");
  const out: LedgerQueryParams = {
    ledger,
    cacheDir: resolveCacheDir(ledger, params.cache_dir, env),
  };
  if (params.files !== undefined) out.files = parseFiles(params.files);
  if (params.boot !== undefined) out.boot = parseBoot(params.boot);
  return out;
}

function validId(id: unknown): boolean {
  return id === null || typeof id === "string" || (typeof id === "number" && Number.isFinite(id));
}

export function isLedgerRpc(request: unknown): request is Record<string, unknown> & {
  method: "daemon.ledger.ref" | "daemon.ledger.usage" | "daemon.ledger.close";
} {
  return (
    record(request) &&
    request.jsonrpc === "2.0" &&
    typeof request.method === "string" &&
    METHODS.has(request.method)
  );
}

function dispatch(
  sessions: DaemonLedgerSessions,
  method: "daemon.ledger.ref" | "daemon.ledger.usage" | "daemon.ledger.close",
  params: unknown,
  env: NodeJS.ProcessEnv,
): unknown {
  if (method === "daemon.ledger.close") {
    if (params !== undefined && !record(params))
      throw new InvalidParams("params must be an object");
    if (record(params)) assertKeys(params, ["ledger"]);
    const ledger =
      record(params) && params.ledger !== undefined
        ? parsePath(params.ledger, "ledger")
        : undefined;
    return { ok: true, closed: sessions.close(ledger) };
  }
  if (!record(params)) throw new InvalidParams("params must be an object");
  if (method === "daemon.ledger.ref") {
    assertKeys(params, ["ledger", "key", "cache_dir", "files", "boot"]);
    const key = params.key === null ? null : parseText(params.key, "key");
    return sessions.ref({ ...parseCommon(params, env), key });
  }
  assertKeys(params, ["ledger", "keys", "identities", "cache_dir", "files", "boot"]);
  const keys = parseKeys(params.keys, "keys");
  const identities =
    params.identities !== undefined ? parseKeys(params.identities, "identities") : undefined;
  return sessions.usage({
    ...parseCommon(params, env),
    keys,
    ...(identities !== undefined ? { identities } : {}),
  });
}

export function handleLedgerRpc(
  sessions: DaemonLedgerSessions,
  request: unknown,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (!isLedgerRpc(request)) return undefined;
  const notification = !Object.hasOwn(request, "id");
  if (!notification && !validId(request.id)) return invalidRequestReply;
  const header = { jsonrpc: "2.0", id: request.id };
  try {
    const result = dispatch(sessions, request.method, request.params, env);
    return notification ? "" : JSON.stringify({ ...header, result });
  } catch (error) {
    if (notification) return "";
    const fault =
      error instanceof InvalidParams
        ? { code: -32602, message: error.message }
        : { code: -32603, message: "Daemon ledger query failed" };
    return JSON.stringify({ ...header, error: fault });
  }
}
