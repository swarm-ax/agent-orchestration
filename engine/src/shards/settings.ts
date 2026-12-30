// Settings for sharded storage, read from `preferences.storage` in user assets.
//
// | Key                 | Default  | Override                                                  |
// | ------------------- | -------- | --------------------------------------------------------- |
// | `layout`            | `single` | `sharded` opts in to per-host/per-repository shards.     |
// | `durability`        | `off`    | `on` fsyncs each append (and a new file's directory).     |
// | `lock_timeout_ms`   | `5000`   | Positive integer: wait for a busy shard lock this long.  |
// | `lock_retry_min_ms` | `1`      | Integer 1..9007199254740: shortest pause between attempts. |
// | `lock_retry_max_ms` | `10`     | Integer min..9007199254740: longest pause between attempts. |
// | `max_drift_ms`      | `86400000` | Positive integer: reject peer stamps this far ahead.    |
//
// `layout: single` is the kill switch: it keeps today's single-host ledger files
// (avoids colliding with the retired `ledger.layout: split` name).
export type StorageLayout = "single" | "sharded";
export type ShardSettings = {
  readonly layout: StorageLayout;
  readonly durable: boolean;
  readonly lockTimeoutMs: number;
  readonly lockRetryMinMs: number;
  readonly lockRetryMaxMs: number;
  readonly maxDriftMs: number;
};

export const SHARD_DEFAULTS: ShardSettings = {
  layout: "single",
  durable: false,
  lockTimeoutMs: 5000,
  lockRetryMinMs: 1,
  lockRetryMaxMs: 10,
  maxDriftMs: 86_400_000,
};

// Retry pauses are scaled to µs for index-store/locks.ts, so they must stay safe integers there.
const RETRY_MAX_MS = Math.floor(Number.MAX_SAFE_INTEGER / 1000);

function field(
  storage: Record<string, unknown>,
  key: string,
  fallback: number,
  max = Number.MAX_SAFE_INTEGER,
): number {
  const value = storage[key] ?? fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0 || value > max)
    throw new RangeError(
      `Invalid ${key}; action: set preferences.storage.${key} to a positive integer up to ${max} or remove it`,
    );
  return value;
}

function choice<T extends string>(value: unknown, options: readonly T[], key: string): T {
  const found = options.find((option) => option === value);
  if (found === undefined)
    throw new RangeError(
      `Invalid ${key}; action: set preferences.storage.${key} to ${options.join(" or ")}`,
    );
  return found;
}

/** Resolve `preferences.storage`; a missing object or key keeps its default. */
export function resolveShardSettings(storage: unknown): ShardSettings {
  if (storage === undefined || storage === null) return SHARD_DEFAULTS;
  if (typeof storage !== "object" || Array.isArray(storage))
    throw new TypeError("Invalid storage; action: set preferences.storage to a mapping");
  const raw = storage as Record<string, unknown>;
  const settings: ShardSettings = {
    layout: choice(raw.layout ?? SHARD_DEFAULTS.layout, ["single", "sharded"], "layout"),
    durable: choice(raw.durability ?? "off", ["off", "on"], "durability") === "on",
    lockTimeoutMs: field(raw, "lock_timeout_ms", SHARD_DEFAULTS.lockTimeoutMs),
    lockRetryMinMs: field(raw, "lock_retry_min_ms", SHARD_DEFAULTS.lockRetryMinMs, RETRY_MAX_MS),
    lockRetryMaxMs: field(raw, "lock_retry_max_ms", SHARD_DEFAULTS.lockRetryMaxMs, RETRY_MAX_MS),
    maxDriftMs: field(raw, "max_drift_ms", SHARD_DEFAULTS.maxDriftMs),
  };
  if (settings.lockRetryMinMs > settings.lockRetryMaxMs)
    throw new RangeError(
      "Invalid lock retry range; action: set preferences.storage.lock_retry_min_ms <= lock_retry_max_ms",
    );
  return settings;
}
