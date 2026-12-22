import type { ServerResponse } from "node:http";

import { record } from "../contracts.ts";
import type { EventBus } from "../daemon-events.ts";
import { setting } from "./entry.ts";
import { envelopeVersion, modernVersions } from "./server.ts";

const maxUris = 64;
const keepAliveMs = 15_000;
// A graceful end gives a reader this long to take the final bytes before the socket goes.
const drainMs = 5000;
const maxIdLength = 128;
const subscriptionKey = "io.modelcontextprotocol/subscriptionId";
const seqKey = "orch/seq";
const scheme = "orch://";
// Variables after the kind segment; each is one RFC 6570 simple-expanded (percent-encoded) segment.
const templates = new Map([
  ["plans", 2],
  ["leases", 1],
  ["gates", 2],
]);
const supported =
  "orch://plans/{repo}/{slug}, orch://fleet/exceptions, orch://leases/{repo} or orch://gates/{repo}/{ref}";

interface Reply {
  status: number;
  body: string;
}
type Id = string | number;

function refuse(status: number, id: Id | null, code: number, message: string, data?: object) {
  const error = data === undefined ? { code, message } : { code, message, data };
  return { status, body: JSON.stringify({ jsonrpc: "2.0", id, error }) + "\n" };
}

const hex = (code: number | undefined) =>
  code !== undefined &&
  ((code >= 48 && code <= 57) || (code >= 65 && code <= 70) || (code >= 97 && code <= 102));

// True when `part` holds only RFC 3986 unreserved characters and %XX escapes.
function encodedSegment(part: string): boolean {
  for (let i = 0; i < part.length; i++) {
    const code = part.charCodeAt(i);
    if (code === 37) {
      if (!hex(part.charCodeAt(i + 1)) || !hex(part.charCodeAt(i + 2))) return false;
      i += 2;
    } else if (
      !(code >= 48 && code <= 57) &&
      !(code >= 65 && code <= 90) &&
      !(code >= 97 && code <= 122) &&
      !"-._~".includes(part[i] ?? "")
    )
      return false;
  }
  return part !== "";
}

// The repo whose events invalidate the URI, null for the fleet view (every event), or
// undefined for an unsupported URI.
function scope(uri: string): string | null | undefined {
  if (uri === scheme + "fleet/exceptions") return null;
  if (!uri.startsWith(scheme)) return undefined;
  const [kind = "", ...rest] = uri.slice(scheme.length).split("/");
  if (templates.get(kind) !== rest.length || !rest.every(encodedSegment)) return undefined;
  let parts: string[];
  try {
    parts = rest.map((part) => decodeURIComponent(part));
  } catch {
    return undefined;
  }
  return parts.every((part) => part !== "") ? parts[0] : undefined;
}

function targets(params: unknown): Map<string, string | null> | string {
  const notifications = record(params) ? params.notifications : undefined;
  if (!record(notifications)) return "Invalid params: pass a notifications filter";
  const raw = notifications.resourceSubscriptions;
  const uris = raw === undefined ? [] : raw;
  if (!Array.isArray(uris) || !uris.every((uri: unknown) => typeof uri === "string"))
    return "Invalid params: resourceSubscriptions must be an array of URI strings";
  if (uris.length > maxUris)
    return `Too many URIs (${uris.length}); action: listen to at most ${maxUris} URIs per stream`;
  const found = new Map<string, string | null>();
  for (const uri of uris) {
    const repo = scope(uri);
    if (repo === undefined)
      return `Unsupported URI ${JSON.stringify(uri)}; action: listen to ${supported}`;
    found.set(uri, repo);
  }
  return found;
}

function limits(env: NodeJS.ProcessEnv): { idleMs: number; maxListeners: number } | string {
  try {
    const idleMs = setting(env, "AO_MCP_LISTEN_IDLE_SECONDS") * 1000;
    return { idleMs, maxListeners: setting(env, "AO_MCP_MAX_LISTENERS") };
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

const frame = (body: object): string => `data: ${JSON.stringify({ jsonrpc: "2.0", ...body })}\n\n`;

function stream(
  res: ServerResponse,
  id: Id,
  uris: Map<string, string | null>,
  bus: EventBus,
  idleMs: number,
): void {
  const meta = { [subscriptionKey]: id };
  // Coalesced invalidations: one entry per URI holding the latest seq, so a slow consumer
  // holds at most maxUris entries and never a queue.
  const pending = new Map<string, number>();
  let blocked = false;
  let scheduled = false;
  const write = (chunk: string) => {
    blocked = !res.write(chunk);
  };
  const flush = () => {
    scheduled = false;
    // A client gone after setImmediate(flush) must not re-arm the idle timer.
    if (blocked || pending.size === 0 || res.writableEnded || res.destroyed) return;
    let chunk = "";
    for (const [uri, seq] of pending) {
      const params = { _meta: { ...meta, [seqKey]: seq }, uri };
      chunk += frame({ method: "notifications/resources/updated", params });
    }
    pending.clear();
    clearTimeout(idle);
    idle = setTimeout(finish, idleMs).unref();
    write(chunk);
  };
  const stop = () => {
    unsubscribe();
    clearTimeout(idle);
    clearInterval(beat);
  };
  const finish = () => {
    stop();
    if (res.writableEnded) return;
    res.end(frame({ id, result: { resultType: "complete", _meta: meta } }));
    const linger = setTimeout(() => res.destroy(), drainMs).unref();
    const settle = () => clearTimeout(linger);
    res.once("finish", settle);
    res.once("close", settle);
  };
  const unsubscribe = bus.subscribe((event) => {
    if (event === undefined) {
      finish();
      return;
    }
    for (const [uri, repo] of uris)
      if (repo === null || event.repo === null || event.repo === repo) pending.set(uri, event.seq);
    if (scheduled || pending.size === 0) return;
    scheduled = true;
    setImmediate(flush);
  });
  // The socket keeps the daemon alive; these timers alone never do.
  let idle = setTimeout(finish, idleMs).unref();
  const beat = setInterval(() => {
    if (!blocked) write(":\n\n");
  }, keepAliveMs).unref();
  res.on("drain", () => {
    blocked = false;
    flush();
  });
  res.once("close", stop);
  res.socket?.setTimeout(0);
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    "X-Accel-Buffering": "no",
  });
  // The honored filter: resource updates only; list-change kinds are left out.
  const notifications = uris.size === 0 ? {} : { resourceSubscriptions: [...uris.keys()] };
  write(
    frame({
      method: "notifications/subscriptions/acknowledged",
      params: { _meta: meta, notifications },
    }),
  );
}

// Answers a subscriptions/listen request: a JSON-RPC error reply, or undefined once the SSE
// stream owns `res`. Header and bearer checks already ran in serveMcp and the daemon route.
export function openListen(
  res: ServerResponse,
  request: Record<string, unknown>,
  bus: EventBus,
  env: NodeJS.ProcessEnv,
): Reply | undefined {
  // A client gone during the route's awaits gets nothing and takes no listener slot.
  if (res.destroyed) return undefined;
  const { id, params } = request;
  if (typeof id !== "string" && typeof id !== "number")
    return refuse(400, null, -32600, "Invalid Request: subscriptions/listen needs an id");
  // The id rides on every notification, so a long one would multiply by the 64-frame flush.
  if (typeof id === "string" && id.length > maxIdLength)
    return refuse(400, null, -32600, `Invalid Request: the id is longer than ${maxIdLength}`);
  const requested = envelopeVersion(params);
  if (requested === undefined || !modernVersions.includes(requested))
    return refuse(400, id, -32022, "Unsupported protocol version", {
      supported: modernVersions,
      requested,
    });
  const uris = targets(params);
  if (typeof uris === "string") return refuse(400, id, -32602, uris);
  const settings = limits(env);
  if (typeof settings === "string") return refuse(500, id, -32603, settings);
  if (bus.listenerCount >= settings.maxListeners)
    return refuse(
      429,
      id,
      -32000,
      `Too many listen streams (${settings.maxListeners}); action: close an unused stream or raise AO_MCP_MAX_LISTENERS`,
    );
  stream(res, id, uris, bus, settings.idleMs);
  return undefined;
}
