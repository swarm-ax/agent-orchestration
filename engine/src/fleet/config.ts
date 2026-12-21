import { BurstShaper } from "../singleflight/entry.ts";

export type FleetConfig = {
  readonly observer: {
    readonly enabled: boolean;
    readonly capacity: number;
    readonly maxRate: number;
  };
  readonly digest: { readonly enabled: boolean; readonly dailyCap: number };
};

// 100 cold repos at P2 need 100 tokens: 75% of a 136-token bucket is 102, so a cold board
// needs no refill wait. The previous 16/16 budget left 12 tokens and took ~5.5 s.
export const fleetDefaults: FleetConfig = {
  observer: { enabled: true, capacity: 136, maxRate: 16 },
  digest: { enabled: true, dailyCap: 5 },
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

// Kill switches are independent: AO_FLEET_OBSERVER=off keeps the digest and the reverse.
function switchOf(env: Env, name: string, fallback: boolean): boolean {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  if (raw === "on" || raw === "off") return raw === "on";
  throw new Error(`Invalid ${name}; action: set ${name} to on or off`);
}

export function resolveFleetConfig(env: Env, base: FleetConfig = fleetDefaults): FleetConfig {
  return {
    observer: {
      enabled: switchOf(env, "AO_FLEET_OBSERVER", base.observer.enabled),
      capacity: integer(env, "AO_FLEET_OBSERVER_CAPACITY", base.observer.capacity, 1, 4096),
      maxRate: integer(env, "AO_FLEET_OBSERVER_MAX_RATE", base.observer.maxRate, 1, 1000),
    },
    digest: {
      enabled: switchOf(env, "AO_FLEET_DIGEST", base.digest.enabled),
      dailyCap: integer(env, "AO_FLEET_OWNER_DIGEST_DAILY_CAP", base.digest.dailyCap, 0, 1000),
    },
  };
}

export function observerShaper(
  config: FleetConfig["observer"],
  nowMs?: () => number,
): BurstShaper<() => void> {
  return new BurstShaper<() => void>({
    capacity: config.capacity,
    maxRate: config.maxRate,
    ...(nowMs === undefined ? {} : { nowMs }),
  });
}
