import process from "node:process";

import { record } from "./contracts.ts";
import { engineId, engineRoot, engineVersion, scriptsId, tsDaemon } from "./daemon-checkout.ts";
import * as df from "./daemon-frames.ts";
import { assets, settings } from "./daemon-rpc.ts";

export { LanePool } from "./daemon-pool.ts";
export { settings };

export type Lane = "query-fast" | "mutate-fast" | "slow-io";

const defaultMaxWorkers = 2;
const maxWorkersLimit = 16;
const defaultTimeoutMs = 30_000;
const minTimeoutMs = 1_000;
const maxTimeoutMs = 300_000;

const slowCommands = new Set([
  "land-check",
  "probe",
  "retro-check",
  "worktrees",
  "prod-check",
  "tick",
  "correct-identity",
  "scope",
]);

const boardSlowFlags = ["--reconcile", "--forge-repo"];
const boardAllFlags = [
  "--help",
  "--full",
  "--assets",
  "--now",
  "--mine",
  "--ack-version",
  "--available",
  "--plans-dir",
  "--json",
  "--publish",
  "--repo",
  "--repo-dir",
  "--reconcile",
  "--forge-repo",
  "--ledger",
  "--nudge",
  "--fields",
  "--limit",
  "--cursor",
  "--exceptions",
  "--idempotency-key",
];

const reviewRoundSlowFlags = [
  "--base",
  "--head",
  "--delta-from",
  "--rebase-from",
  "--merge-from",
  "--forge-state",
  "--brief",
];
const reviewRoundAllFlags = [
  "--help",
  "--full",
  "--assets",
  "--now",
  "--catalog",
  "--selection",
  "--repo",
  "--repo-name",
  "--repo-dir",
  "--ref",
  "--run-id",
  "--forge-state",
  "--result",
  "--finding-class",
  "--from-report",
  "--self",
  "--text-only",
  "--brief",
  "--cap",
  "--close-and-redesign",
  "--base",
  "--head",
  "--delta-from",
  "--rebase-from",
  "--merge-from",
  "--resolves",
  "--evidence",
  "--dirty",
  "--reviewer",
  "--implementer",
  "--report",
  "--ledger",
  "--idempotency-key",
];

export type Frame = {
  jsonrpc?: unknown;
  id?: unknown;
  params?: unknown;
  method?: unknown;
  engine_version?: unknown;
  engine_id?: unknown;
  scripts_id?: unknown;
  engine_root?: unknown;
  cwd?: unknown;
  assets?: unknown;
  python?: unknown;
  context?: unknown;
};

export function frame(line: string): Frame {
  try {
    const value: unknown = JSON.parse(line);
    if (value !== null && typeof value === "object") return value;
  } catch {
    /* The dispatcher reports parse errors. */
  }
  return {};
}

// Python and the loader read these only at startup.
const startupOnly = ["LANG", "LC_ALL", "LC_CTYPE", "LD_LIBRARY_PATH", "LD_PRELOAD", "PYTHONTZPATH"];
function sameStartup(context: unknown): boolean {
  return (
    df.validContext(context) && startupOnly.every((key) => context.env[key] === process.env[key])
  );
}

export function matchesCaller(request: Frame, python: string | undefined): boolean {
  return (
    request.engine_version === engineVersion &&
    request.engine_id === engineId &&
    request.scripts_id === scriptsId &&
    request.engine_root === engineRoot &&
    (request.context === undefined ||
      (request.assets !== undefined &&
        (tsDaemon || (python !== undefined && request.python === python)) &&
        sameStartup(request.context))) &&
    (request.cwd === undefined || df.validCwd(request.cwd)) &&
    (request.assets === undefined || request.assets === assets())
  );
}

export function controlFrame(request: Frame): boolean {
  return (
    request.jsonrpc === "2.0" &&
    (request.method === "daemon.hello" || request.method === "daemon.health")
  );
}

function parseStrictInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined) return fallback;
  if (raw === "") return Number.NaN;
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (code < 48 || code > 57) return Number.NaN;
  }
  return Number(raw);
}

function parseLane2MaxWorkers(raw: string | undefined): number {
  const value = parseStrictInt(raw, defaultMaxWorkers);
  if (!Number.isInteger(value) || value < 1 || value > maxWorkersLimit)
    throw new Error(
      `Invalid Lane 2 worker cap; action: set AO_LANE2_MAX_WORKERS to an integer from 1 to ${maxWorkersLimit}`,
    );
  return value;
}

function parseLane2TimeoutMs(raw: string | undefined): number {
  const value = parseStrictInt(raw, defaultTimeoutMs);
  if (!Number.isInteger(value) || value < minTimeoutMs || value > maxTimeoutMs)
    throw new Error(
      `Invalid Lane 2 timeout; action: set AO_LANE2_TIMEOUT_MS to an integer from ${minTimeoutMs} to ${maxTimeoutMs}`,
    );
  return value;
}

export function parseDaemonLimits(
  config: { idle: number; port?: number },
  seconds?: string,
  httpPort?: string,
  env: NodeJS.ProcessEnv = process.env,
): { idle: number; port: number | undefined; lane2MaxWorkers: number; lane2TimeoutMs: number } {
  const idle = Number(seconds ?? config.idle);
  const port = httpPort === undefined ? config.port : Number(httpPort);
  if (
    port !== undefined &&
    (!Number.isInteger(port) ||
      port < 0 ||
      port > 65535 ||
      (httpPort !== undefined && String(port) !== httpPort))
  )
    throw new Error(
      "Invalid HTTP port; action: set --http-port or preferences.daemon.http_port to an integer from 0 to 65535",
    );
  if (!Number.isSafeInteger(idle) || idle <= 0 || idle > 2147483)
    throw new Error(
      "Invalid idle seconds; action: set --idle-seconds or preferences.daemon.idle_exit_seconds to an integer from 1 to 2147483",
    );
  return {
    idle,
    port,
    lane2MaxWorkers: parseLane2MaxWorkers(env.AO_LANE2_MAX_WORKERS),
    lane2TimeoutMs: parseLane2TimeoutMs(env.AO_LANE2_TIMEOUT_MS),
  };
}

function hasAnySlowFlag(
  argv: unknown[],
  slowFlags: readonly string[],
  allFlags: readonly string[],
): boolean {
  for (const arg of argv) {
    if (arg === "--") break;
    if (typeof arg !== "string" || !arg.startsWith("--") || arg.length < 3) continue;
    const eq = arg.indexOf("=");
    const flag = eq < 0 ? arg : arg.slice(0, eq);
    if (slowFlags.includes(flag)) return true;
    const matches = allFlags.filter((opt) => opt.startsWith(flag));
    if (matches.length === 1 && matches[0] !== undefined && slowFlags.includes(matches[0]))
      return true;
  }
  return false;
}

function isSlowCommand(method: string, command: string, argv: unknown[]): boolean {
  if (slowCommands.has(command)) return true;
  if (command === "board")
    return method === "mutate" || hasAnySlowFlag(argv, boardSlowFlags, boardAllFlags);
  if (command === "review-round")
    return hasAnySlowFlag(argv, reviewRoundSlowFlags, reviewRoundAllFlags);
  return false;
}

export function classifyLane(request: unknown): Lane {
  if (!record(request) || request.jsonrpc !== "2.0") return "query-fast";
  const method = request.method;
  if (method !== "query" && method !== "mutate") return "query-fast";
  const params = request.params;
  if (record(params) && typeof params.command === "string") {
    const argv = Array.isArray(params.argv) ? params.argv : [];
    if (isSlowCommand(method, params.command, argv)) return "slow-io";
  }
  return method === "mutate" ? "mutate-fast" : "query-fast";
}

export function isolated(request: unknown, ts: boolean): boolean {
  if (Array.isArray(request))
    return ts && request.some((item: unknown) => !Array.isArray(item) && isolated(item, ts));
  const lane = classifyLane(request);
  return lane === "slow-io" || (ts && lane === "mutate-fast");
}

export function shouldSplitLaneBatch(items: unknown[]): boolean {
  return items.some((item) => classifyLane(item) === "slow-io");
}
