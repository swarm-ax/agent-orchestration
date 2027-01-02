import { record } from "./contracts.ts";

export type Lane = "query-fast" | "mutate-fast" | "slow-io";

export const defaultLane2TimeoutMs = 30_000;
const minLane2TimeoutMs = 1_000;
const maxLane2TimeoutMs = 300_000;
export const slowIoClientHeadroomMs = 5_000;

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

export function parseStrictInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined) return fallback;
  if (raw === "") return Number.NaN;
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (code < 48 || code > 57) return Number.NaN;
  }
  return Number(raw);
}

function isValidLane2TimeoutMs(value: number): boolean {
  return Number.isInteger(value) && value >= minLane2TimeoutMs && value <= maxLane2TimeoutMs;
}

export function parseLane2TimeoutMs(raw: string | undefined): number {
  const value = parseStrictInt(raw, defaultLane2TimeoutMs);
  if (!isValidLane2TimeoutMs(value))
    throw new Error(
      `Invalid Lane 2 timeout; action: set AO_LANE2_TIMEOUT_MS to an integer from ${minLane2TimeoutMs} to ${maxLane2TimeoutMs}`,
    );
  return value;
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

export function shouldSplitLaneBatch(items: unknown[]): boolean {
  return items.some((item) => classifyLane(item) === "slow-io");
}

export function isSlowIoRaw(raw: string): boolean {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? shouldSplitLaneBatch(parsed)
      : classifyLane(parsed) === "slow-io";
  } catch {
    return false;
  }
}

export function resolveSlowIoDeadline(
  serverTimeoutMs: number | undefined,
  envTimeoutRaw: string | undefined,
  fastDeadlineMs: number,
): number {
  let effective = defaultLane2TimeoutMs;
  if (serverTimeoutMs !== undefined && isValidLane2TimeoutMs(serverTimeoutMs)) {
    effective = serverTimeoutMs;
  } else if (envTimeoutRaw !== undefined) {
    const parsed = parseStrictInt(envTimeoutRaw, defaultLane2TimeoutMs);
    if (isValidLane2TimeoutMs(parsed)) effective = parsed;
  }
  return Math.max(fastDeadlineMs, effective + slowIoClientHeadroomMs);
}

export function defaultRequestDeadlineMs(
  raw: string,
  fastDeadlineMs: number,
  options?: {
    explicitTimeout?: number | undefined;
    serverTimeoutMs?: number | undefined;
    envTimeoutRaw?: string | undefined;
  },
): number {
  if (options?.explicitTimeout !== undefined) return options.explicitTimeout;
  if (!isSlowIoRaw(raw)) return fastDeadlineMs;
  return resolveSlowIoDeadline(options?.serverTimeoutMs, options?.envTimeoutRaw, fastDeadlineMs);
}
