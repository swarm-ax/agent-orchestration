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
  | "harness_warning"
  | "fallback_turns"
  | "fallback_bytes"
  | "no_telemetry_below_fallback";

export type ContextBudgetConfig = {
  readonly refreshCap?: number | undefined;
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
  readonly transcriptBytes?: number | undefined;
  readonly atBoundary?: boolean | undefined;
  readonly harnessWarning?: boolean | undefined;
  readonly config?: ContextBudgetConfig | undefined;
};

export type ContextBudgetDecision = {
  readonly action: "keep" | "refresh";
  readonly reason: ContextBudgetReason;
  readonly threshold: number;
  readonly minCalls: number;
  readonly cacheProfile: CacheProfile;
  readonly telemetry: boolean;
};

const DEFAULT_CACHE_WRITE_PROVIDERS: readonly string[] = [
  "claude",
  "anthropic",
  "claudeagent",
  "claude_code",
  "claude-code",
];

function isNonNegFinite(value: number | undefined): value is number {
  return value !== undefined && Number.isFinite(value) && value >= 0;
}

function positiveIntOr(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isInteger(value) && value > 0 ? value : fallback;
}

function nonNegIntOr(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isInteger(value) && value >= 0 ? value : fallback;
}

function resolveFraction(value: number | undefined): number {
  return value !== undefined && Number.isFinite(value) && value > 0 && value <= 1
    ? value
    : DEFAULT_WINDOW_FRACTION;
}

export function cacheProfileForProvider(
  provider: string | undefined,
  cacheWriteProviders?: readonly string[],
): CacheProfile {
  const normalized = provider?.trim().toLowerCase() ?? "";
  if (normalized.length === 0) return "implicit_cache";
  const list = cacheWriteProviders ?? DEFAULT_CACHE_WRITE_PROVIDERS;
  return list.some((entry) => entry.trim().toLowerCase() === normalized)
    ? "cache_write"
    : "implicit_cache";
}

export function computeRefreshThreshold(
  contextWindow: number | undefined,
  config?: ContextBudgetConfig,
): number {
  const cap = positiveIntOr(config?.refreshCap, DEFAULT_REFRESH_CAP);
  if (contextWindow === undefined || !Number.isInteger(contextWindow) || contextWindow <= 0) {
    return cap;
  }
  const fraction = resolveFraction(config?.windowFraction);
  return Math.min(cap, Math.floor(fraction * contextWindow));
}

export function computeMinCalls(
  provider: string | undefined,
  config?: ContextBudgetConfig,
): number {
  return cacheProfileForProvider(provider, config?.cacheWriteProviders) === "cache_write"
    ? nonNegIntOr(config?.minCallsCacheWrite, DEFAULT_MIN_CALLS_CACHE_WRITE)
    : nonNegIntOr(config?.minCallsImplicitCache, DEFAULT_MIN_CALLS_IMPLICIT_CACHE);
}

export function evaluateContextBudget(input: ContextBudgetInput): ContextBudgetDecision {
  const cacheProfile = cacheProfileForProvider(input.provider, input.config?.cacheWriteProviders);
  const threshold = computeRefreshThreshold(input.contextWindow, input.config);
  const minCalls = computeMinCalls(input.provider, input.config);
  const telemetry = isNonNegFinite(input.contextTokens);
  const decide = (
    action: "keep" | "refresh",
    reason: ContextBudgetReason,
  ): ContextBudgetDecision => ({ action, reason, threshold, minCalls, cacheProfile, telemetry });

  if (input.atBoundary === false) {
    return decide("keep", "not_at_boundary");
  }

  if (telemetry) {
    if (input.contextTokens < threshold) {
      return decide("keep", "below_threshold");
    }
    if (isNonNegFinite(input.callsSinceRefresh) && input.callsSinceRefresh < minCalls) {
      return decide("keep", "hysteresis_wait");
    }
    return decide("refresh", "threshold_reached");
  }

  if (input.harnessWarning === true) {
    return decide("refresh", "harness_warning");
  }
  const fallbackTurns = positiveIntOr(input.config?.fallbackTurns, DEFAULT_FALLBACK_TURNS);
  if (isNonNegFinite(input.turnsSinceRefresh) && input.turnsSinceRefresh >= fallbackTurns) {
    return decide("refresh", "fallback_turns");
  }
  const fallbackBytes = positiveIntOr(input.config?.fallbackBytes, DEFAULT_FALLBACK_BYTES);
  if (isNonNegFinite(input.transcriptBytes) && input.transcriptBytes >= fallbackBytes) {
    return decide("refresh", "fallback_bytes");
  }
  return decide("keep", "no_telemetry_below_fallback");
}
