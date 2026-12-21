import { BurstShaper } from "../singleflight/entry.ts";

export type FleetConfig = {
  readonly observer: {
    readonly enabled: boolean;
    readonly capacity: number;
    readonly maxRate: number;
    readonly concurrency: number;
    readonly timeoutMs: number;
    readonly forgeTimeoutMs: number;
  };
  readonly digest: { readonly enabled: boolean; readonly dailyCap: number };
  readonly capacity: {
    readonly enabled: boolean;
    readonly perRepo: number;
    readonly leaseMs: number;
    readonly waitMs: number;
  };
};

// 100 cold repos at P2 need 100 tokens: 75% of a 136-token bucket is 102, so a cold board
// needs no refill wait. The previous 16/16 budget left 12 tokens and took ~5.5 s.
// At 420 ms per request (42 s / 100 repos sequentially), 16 in flight take 7 waves (~3 s);
// 8 take 13 waves (~5.5 s). The reconcile deadline answers the rest as missing.
// A repo starts at perRepo claim slots; measured contention shrinks it (fleet/capacity.ts).
export const fleetDefaults: FleetConfig = {
  observer: {
    enabled: true,
    capacity: 136,
    maxRate: 16,
    concurrency: 16,
    timeoutMs: 4_000,
    forgeTimeoutMs: 20_000,
  },
  digest: { enabled: true, dailyCap: 5 },
  capacity: { enabled: true, perRepo: 4, leaseMs: 600_000, waitMs: 60_000 },
};

type Env = Readonly<Record<string, string | undefined>>;

function integer(env: Env, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  // Canonical decimal only: rejects "2.5", "1e2", "007" and surrounding blanks.
  if (String(value) !== raw || !Number.isSafeInteger(value) || value < min || value > max)
    throw new Error(`Invalid ${name}; action: set ${name} to an integer from ${min} to ${max}`);
  return value;
}

// Kill switches are independent: AO_FLEET_OBSERVER, AO_FLEET_DIGEST and AO_FLEET_CAPACITY.
function switchOf(env: Env, name: string, fallback: boolean): boolean {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  if (raw === "on" || raw === "off") return raw === "on";
  throw new Error(`Invalid ${name}; action: set ${name} to on or off`);
}

export function resolveFleetConfig(env: Env, base: FleetConfig = fleetDefaults): FleetConfig {
  const o = base.observer;
  return {
    observer: {
      enabled: switchOf(env, "AO_FLEET_OBSERVER", base.observer.enabled),
      capacity: integer(env, "AO_FLEET_OBSERVER_CAPACITY", base.observer.capacity, 1, 4096),
      maxRate: integer(env, "AO_FLEET_OBSERVER_MAX_RATE", base.observer.maxRate, 1, 1000),
      concurrency: integer(env, "AO_FLEET_OBSERVER_CONCURRENCY", base.observer.concurrency, 1, 64),
      timeoutMs: integer(env, "AO_FLEET_RECONCILE_TIMEOUT_MS", o.timeoutMs, 100, 60_000),
      forgeTimeoutMs: integer(env, "AO_FLEET_FORGE_TIMEOUT_MS", o.forgeTimeoutMs, 1000, 300_000),
    },
    digest: {
      enabled: switchOf(env, "AO_FLEET_DIGEST", base.digest.enabled),
      dailyCap: integer(env, "AO_FLEET_OWNER_DIGEST_DAILY_CAP", base.digest.dailyCap, 0, 1000),
    },
    capacity: {
      enabled: switchOf(env, "AO_FLEET_CAPACITY", base.capacity.enabled),
      perRepo: integer(env, "AO_FLEET_CAPACITY_PER_REPO", base.capacity.perRepo, 1, 256),
      leaseMs: integer(env, "AO_FLEET_CAPACITY_LEASE_MS", base.capacity.leaseMs, 1000, 86_400_000),
      waitMs: integer(env, "AO_FLEET_CAPACITY_WAIT_MS", base.capacity.waitMs, 1000, 3_600_000),
    },
  };
}

/**
 * The daemon's forge credential, read once at start: GH_TOKEN, then GITHUB_TOKEN (gh's own
 * order). Without one daemon.fleet.reconcile answers fallback and callers keep their path.
 */
export function forgeToken(env: Env): string | undefined {
  for (const value of [env.GH_TOKEN, env.GITHUB_TOKEN])
    if (value !== undefined && value.trim() !== "") return value.trim();
  return undefined;
}

export function observerShaper(
  config: Pick<FleetConfig["observer"], "capacity" | "maxRate">,
  nowMs?: () => number,
): BurstShaper<() => void> {
  return new BurstShaper<() => void>({
    capacity: config.capacity,
    maxRate: config.maxRate,
    ...(nowMs === undefined ? {} : { nowMs }),
  });
}
