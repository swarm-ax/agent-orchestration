import type { SelectCapture } from "../commands/ops/discover.ts";
/**
 * Per-command runtime router. Pure: the caller injects the loaded assets,
 * the environment and the probed runtime availability; nothing here reads
 * files or spawns processes. Settings, defaults and overrides: README.md.
 */
import type { LockMeter } from "../commands/review/reviews-lock.ts";
import type { ParsedAvailableFile } from "../host/discovery.ts";
import { isMap, overrideWarning, resolveSlices, type SliceDecision } from "./resolve.ts";

export type Runtime = "native" | "node" | "python-bridge" | "unavailable";

/**
 * Commands with a TypeScript implementation. Slice PRs add their commands
 * here; everything else always routes to the Python bridge.
 */
const DISPATCHED_COMMANDS: readonly string[] = [
  "hook probe",
  "classify",
  "surface",
  "policy",
  "severity",
  "select",
  "defer",
  "escalate",
  "dispatch-check",
  "launch",
  "scope",
  "review-round",
  "plan",
  "item",
  "decide",
  "pause",
  "resume",
  "plan-check",
  "log",
  "history",
  "report",
  "ledger-check",
  "handback",
  "digest",
  "board",
  "tick",
  "snapshot",
  "retro-check",
  "backlog",
  "usage",
  "check",
  "operator-turn",
  "prod-check",
  "status",
  "exhaust",
  "failure",
  "followups",
  "probe",
  "land-check",
];

export const PORTED_COMMANDS: readonly string[] = DISPATCHED_COMMANDS;

/** Release exclusions: ported commands kept on Node until their native compiler gaps clear. */
export const NODE_SLICES: readonly string[] = [];

export type Env = Readonly<Record<string, string | undefined>>;

/** Caller-selected engine default and bridge admission. Migration metadata must fit on one line. */
export interface RuntimeOptions {
  defaultEngine?: "python" | "ts";
  allowPython?: boolean;
  lastPython?: { tag: string; migrationReference: string };
}

export const DEFAULT_ENGINE = "python";

export function pythonRefusal({ lastPython }: RuntimeOptions): string {
  const reason = "Python is unavailable in this release";
  if (lastPython === undefined) return reason;
  const { tag, migrationReference } = lastPython;
  const command = `npx skills add swarm-ax/agent-orchestration@${tag}`;
  return `${reason}\naction: install the last Python release with ${command} or see ${migrationReference}`;
}

type ProbeBridge = { original: readonly string[]; snapshot: ParsedAvailableFile | undefined };
export interface RouteContext extends RuntimeOptions {
  /** Parsed assets document; only `preferences.runtime.*` is read. */
  assets: unknown;
  env: Env;
  probeBridge?: ProbeBridge | undefined;
  probeIdentity?: ProbeIdentitySource;
  selectCapture?: SelectCapture | undefined;
  lockMeter?: LockMeter | undefined;
  landingLock?: { meter?: LockMeter | undefined; timedOut: boolean };
  /** A working, parity-green native target exists for this host. */
  nativeAvailable: boolean;
  /** The pinned Node (Active LTS, major >= 26) and TypeScript source exist. */
  nodeAvailable: boolean;
  /** Release exclusions: commands whose native build has a compiler gap. */
  nodeSlices?: readonly string[];
  /** Defaults to the commands with a wired dispatcher. */
  registry?: readonly string[];
}

export interface CommandRoute {
  runtime: Runtime;
  reason: string;
  /** False when `AO_NO_DAEMON=1` forces direct execution. */
  daemonAllowed: boolean;
}

export interface Routes {
  routes: Record<string, CommandRoute>;
  warnings: string[];
}

export interface RuntimeSettings {
  engine: "python" | "hybrid" | "ts";
  native: boolean;
  error: string | null;
}

const isEngine = (value: unknown): value is RuntimeSettings["engine"] =>
  value === "python" || value === "hybrid" || value === "ts";
const ABSENT = Symbol("absent");

function preference(assets: unknown, path: string): unknown {
  let value: unknown = isMap(assets) ? assets.preferences : undefined;
  for (const part of path.split(".")) {
    if (!isMap(value) || !Object.hasOwn(value, part)) return ABSENT;
    value = value[part];
  }
  return value;
}

/** Port of `orch_check.runtime_settings`: an explicit python pin always wins. */
export function runtimeSettings(
  assets: unknown,
  env: Env,
  options: RuntimeOptions = {},
): RuntimeSettings {
  const errors: string[] = [];
  const engine = preference(assets, "runtime.engine");
  const native = preference(assets, "runtime.native");
  if (engine !== ABSENT && !isEngine(engine))
    errors.push("set preferences.runtime.engine to python, hybrid or ts");
  if (native !== ABSENT && typeof native !== "boolean")
    errors.push("set preferences.runtime.native to true or false");
  const override = env.AO_ENGINE === "" ? undefined : env.AO_ENGINE;
  if (override !== undefined && !isEngine(override))
    errors.push("unset AO_ENGINE or use python, hybrid or ts");
  const nativeOverride = env.AO_NATIVE;
  if (nativeOverride !== undefined && !["", "0", "1"].includes(nativeOverride))
    errors.push("unset AO_NATIVE or use 0 or 1");
  return chooseEngine(engine, native, override, env, options, errors);
}

function chooseEngine(
  engine: unknown,
  native: unknown,
  override: string | undefined,
  env: Env,
  options: RuntimeOptions,
  errors: readonly string[],
): RuntimeSettings {
  const { defaultEngine = DEFAULT_ENGINE, allowPython = true } = options;
  const python = engine === "python" || override === "python";
  if (!allowPython && python)
    return { engine: defaultEngine, native: false, error: pythonRefusal(options) };
  if (errors.length > 0)
    return {
      engine: defaultEngine,
      native: false,
      error:
        errors.join("; ") + (allowPython ? " and rerun orch.py check" : " and rerun orch check"),
    };
  const pin = isEngine(engine) ? engine : undefined;
  const exported = isEngine(override) ? override : undefined;
  const fallback =
    defaultEngine === "python" && allowPython && env._AO_RELEASED === "1"
      ? "hybrid"
      : defaultEngine;
  const requested = python ? "python" : (exported ?? pin ?? fallback);
  return { engine: requested, native: native !== false && env.AO_NATIVE !== "0", error: null };
}

interface OverrideSplit {
  pins: ReadonlySet<string>;
  invalid: ReadonlySet<string> | "all";
  rest: unknown;
}

/** Separate per-command `python` pins from the native/node entries resolveSlices validates. */
function splitOverrides(raw: unknown, known: ReadonlySet<string>): OverrideSplit {
  if (raw === null || raw === undefined || raw === ABSENT)
    return { pins: new Set(), invalid: new Set(), rest: {} };
  if (!isMap(raw)) return { pins: new Set(), invalid: "all", rest: raw };
  const pins = new Set<string>();
  const invalid = new Set<string>();
  const rest: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (known.has(key) && value === "python") {
      pins.add(key);
      continue;
    }
    if (value !== "native" && value !== "node") invalid.add(key);
    rest[key] = value;
  }
  return { pins, invalid, rest };
}

function sliceRoute(decision: SliceDecision, settings: RuntimeSettings, ctx: RouteContext) {
  const reason = settings.native
    ? decision.reason
    : "native disabled by preferences.runtime.native or AO_NATIVE=0";
  if (decision.runtime === "node" && !ctx.nodeAvailable)
    return { runtime: "python-bridge" as const, reason: `${reason}; Node 26 runtime unavailable` };
  return { runtime: decision.runtime, reason };
}

/** The routing warning a removed `worktrees` override leaves; it is worth showing to the user. */
export const WORKTREES_OVERRIDE = overrideWarning("worktrees");

/**
 * Route each command. Precedence: invalid runtime settings, unported
 * command, python engine, python pin or invalid override, then the slice
 * resolver (native disabled or unavailable, node_slices, override, native),
 * with Node falling back to the Python bridge when Node is unavailable.
 */
export function routeCommands(commands: readonly string[], ctx: RouteContext): Routes {
  const registry = ctx.registry ?? DISPATCHED_COMMANDS;
  const known = new Set(registry);
  const settings = runtimeSettings(ctx.assets, ctx.env, ctx);
  const split = splitOverrides(preference(ctx.assets, "runtime.slice_overrides"), known);
  const nativeOn = settings.native && ctx.nativeAvailable;
  const sliced = resolveSlices(split.rest, ctx.nodeSlices ?? NODE_SLICES, nativeOn, registry);
  const warnings = settings.error === null ? sliced.warnings : [settings.error, ...sliced.warnings];
  const daemonAllowed = ctx.env.AO_NO_DAEMON !== "1";
  const routes: Record<string, CommandRoute> = {};
  for (const command of commands) {
    let route: Omit<CommandRoute, "daemonAllowed">;
    const decision = sliced.decisions[command];
    if (settings.error !== null)
      route = { runtime: "python-bridge", reason: "invalid runtime settings" };
    else if (!known.has(command) || decision === undefined)
      route = { runtime: "python-bridge", reason: "command not ported" };
    else if (settings.engine === "python")
      route = { runtime: "python-bridge", reason: "runtime engine python" };
    else if (split.pins.has(command))
      route = { runtime: "python-bridge", reason: "explicit override" };
    else if (split.invalid === "all" || split.invalid.has(command))
      route = { runtime: "python-bridge", reason: "invalid override" };
    else route = sliceRoute(decision, settings, ctx);
    if (ctx.allowPython === false && route.runtime === "python-bridge") {
      const reason =
        settings.error ??
        (settings.engine === "python" || split.pins.has(command)
          ? pythonRefusal(ctx)
          : route.reason);
      route = { runtime: "unavailable", reason };
    }
    routes[command] = { ...route, daemonAllowed };
  }
  return { routes, warnings };
}

export function routeCommand(
  command: string,
  ctx: RouteContext,
): CommandRoute & { warnings: string[] } {
  const { routes, warnings } = routeCommands([command], ctx);
  return { ...(routes[command] as CommandRoute), warnings };
}
import type { ProbeIdentitySource } from "../commands/assets/probe-paths.ts";
