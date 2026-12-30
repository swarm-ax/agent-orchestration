export const DEFAULT_REFRESH_CAP = 150_000;
export const DEFAULT_WINDOW_FRACTION = 0.5;
export const DEFAULT_MIN_CALLS_CACHE_WRITE = 25;
export const DEFAULT_MIN_CALLS_IMPLICIT_CACHE = 10;
export const DEFAULT_FALLBACK_TURNS = 40;
export const DEFAULT_FALLBACK_BYTES = 600_000;

export type CacheProfile = "cache_write" | "implicit_cache";

export type ContextBudgetReason =
  | "threshold_reached"
  | "hysteresis_wait"
  | "below_threshold"
  | "not_at_boundary"
  | "token_threshold_disabled"
  | "harness_warning"
  | "fallback_turns"
  | "fallback_bytes"
  | "no_telemetry_below_fallback";

export type ContextBudgetConfig = {
  readonly refreshCap?: number | null | undefined;
  readonly windowFraction?: number | undefined;
  readonly minCallsCacheWrite?: number | undefined;
  readonly minCallsImplicitCache?: number | undefined;
  readonly fallbackTurns?: number | undefined;
  readonly fallbackBytes?: number | undefined;
  readonly cacheWriteProviders?: readonly string[] | undefined;
};

export type ContextBudgetInput = {
  readonly provider?: string | undefined;
  readonly contextTokens?: number | undefined;
  readonly contextWindow?: number | undefined;
  readonly callsSinceRefresh?: number | undefined;
  readonly turnsSinceRefresh?: number | undefined;
  /** Total transcript length, for diagnostics only. */
  readonly transcriptBytes?: number | undefined;
  readonly bytesSinceRefresh?: number | undefined;
  readonly atBoundary?: boolean | undefined;
  readonly harnessWarning?: boolean | undefined;
  readonly config?: ContextBudgetConfig | undefined;
};

export type ContextBudgetDecision = {
  readonly action: "keep" | "refresh";
  readonly reason: ContextBudgetReason;
  readonly threshold: number | null;
  readonly minCalls: number;
  readonly cacheProfile: CacheProfile;
  readonly telemetry: boolean;
  readonly actionLine: string;
};

const ACTION_LINES: Record<ContextBudgetReason, string> = {
  threshold_reached: "action: refresh context at batch boundary after saving handoff capsule",
  hysteresis_wait: "action: keep context until callsSinceRefresh reaches minCalls",
  below_threshold: "action: keep context; below refresh threshold",
  not_at_boundary: "action: keep context until turn reaches a batch boundary",
  token_threshold_disabled: "action: keep context; token threshold disabled (refreshCap: null)",
  harness_warning: "action: refresh context; harness compaction warning received",
  fallback_turns: "action: refresh context; turn fallback reached without telemetry",
  fallback_bytes: "action: refresh context; byte fallback reached without telemetry",
  no_telemetry_below_fallback: "action: keep context; no telemetry (set AO_CONTEXT_TOKENS)",
};

const DEFAULT_CACHE_WRITE_PROVIDERS = [
  "claude",
  "anthropic",
  "claudeagent",
  "claude_code",
  "claude-code",
];

function isNonNegFinite(v: number | undefined): v is number {
  return v !== undefined && Number.isFinite(v) && v >= 0;
}
function intOr(v: number | undefined, min: number, fallback: number): number {
  return v !== undefined && Number.isInteger(v) && v >= min ? v : fallback;
}
function resolveFraction(v: number | undefined): number {
  return v !== undefined && Number.isFinite(v) && v > 0 && v <= 1 ? v : DEFAULT_WINDOW_FRACTION;
}

export function cacheProfileForProvider(
  provider: string | undefined,
  cacheWriteProviders?: readonly string[],
): CacheProfile {
  const normalized = provider?.trim().toLowerCase() ?? "";
  if (normalized.length === 0) return "implicit_cache";
  if (cacheWriteProviders !== undefined) {
    return cacheWriteProviders.some((entry) => entry.trim().toLowerCase() === normalized)
      ? "cache_write"
      : "implicit_cache";
  }
  return normalized.startsWith("anthropic") ||
    DEFAULT_CACHE_WRITE_PROVIDERS.some(
      (base) =>
        normalized === base ||
        normalized.startsWith(base + "_") ||
        normalized.startsWith(base + "-"),
    )
    ? "cache_write"
    : "implicit_cache";
}

export function computeRefreshThreshold(
  contextWindow: number | undefined,
  config?: ContextBudgetConfig,
): number | null {
  if (config?.refreshCap === null) return null;
  const cap = intOr(config?.refreshCap, 1, DEFAULT_REFRESH_CAP);
  if (contextWindow === undefined || !Number.isInteger(contextWindow) || contextWindow <= 0) {
    return cap;
  }
  return Math.min(cap, Math.floor(resolveFraction(config?.windowFraction) * contextWindow));
}

export function computeMinCalls(
  provider: string | undefined,
  config?: ContextBudgetConfig,
): number {
  return cacheProfileForProvider(provider, config?.cacheWriteProviders) === "cache_write"
    ? intOr(config?.minCallsCacheWrite, 0, DEFAULT_MIN_CALLS_CACHE_WRITE)
    : intOr(config?.minCallsImplicitCache, 0, DEFAULT_MIN_CALLS_IMPLICIT_CACHE);
}

export function evaluateContextBudget(input: ContextBudgetInput): ContextBudgetDecision {
  const cacheProfile = cacheProfileForProvider(input.provider, input.config?.cacheWriteProviders);
  const threshold = computeRefreshThreshold(input.contextWindow, input.config);
  const minCalls = computeMinCalls(input.provider, input.config);
  const telemetry = isNonNegFinite(input.contextTokens);
  const decide = (
    action: "keep" | "refresh",
    reason: ContextBudgetReason,
  ): ContextBudgetDecision => ({
    action,
    reason,
    threshold,
    minCalls,
    cacheProfile,
    telemetry,
    actionLine: ACTION_LINES[reason],
  });

  if (input.atBoundary === false) return decide("keep", "not_at_boundary");
  if (input.harnessWarning === true) return decide("refresh", "harness_warning");
  if (threshold === null) return decide("keep", "token_threshold_disabled");
  if (telemetry) {
    if (input.contextTokens < threshold) return decide("keep", "below_threshold");
    if (isNonNegFinite(input.callsSinceRefresh) && input.callsSinceRefresh < minCalls) {
      return decide("keep", "hysteresis_wait");
    }
    return decide("refresh", "threshold_reached");
  }
  const fallbackTurns = intOr(input.config?.fallbackTurns, 1, DEFAULT_FALLBACK_TURNS);
  if (isNonNegFinite(input.turnsSinceRefresh) && input.turnsSinceRefresh >= fallbackTurns) {
    return decide("refresh", "fallback_turns");
  }
  const fallbackBytes = intOr(input.config?.fallbackBytes, 1, DEFAULT_FALLBACK_BYTES);
  if (isNonNegFinite(input.bytesSinceRefresh) && input.bytesSinceRefresh >= fallbackBytes) {
    return decide("refresh", "fallback_bytes");
  }
  return decide("keep", "no_telemetry_below_fallback");
}
