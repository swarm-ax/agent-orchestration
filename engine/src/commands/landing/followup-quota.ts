import { partitions } from "../../commands-routing/reviewer-pacing.ts";
import { preference } from "../../core/assets.ts";
import type { YamlMap, YamlValue } from "../../core/yaml.ts";
import { matches, textOf } from "../../outcomes/need-match.ts";
import { pythonRegex } from "../../parity/regex.ts";
import * as m from "../../reviewer-selection/entry.ts";
import { pools, providerConfig } from "../../reviewer-selection/exposed.ts";
import { offerModel } from "../../reviewer-selection/offers.ts";
import { resolvePoolIdForHarness } from "../assets/followups-actions.ts";
import { assetOffers, offerParts, realGroup } from "../assets/followups-readiness.ts";

type Reset = { ms: number; offset: number };
const maps = (v: unknown): YamlMap[] => (Array.isArray(v) ? v.filter((g) => g instanceof Map) : []);

const calendar = pythonRegex("^[0-9]{4}-?[0-9]{2}-?[0-9]{2}");
const offsetAt = pythonRegex(String.raw`([+-])([0-9]{2}):([0-9]{2})\Z`);

function parsed(value: YamlValue | undefined, now: m.Now): Reset | undefined {
  if (typeof value !== "string" || !calendar.test(value.trim())) return undefined;
  const ms = m.parseTime(value, now);
  if (ms === undefined) return undefined;
  const zone = offsetAt.exec(value.trim());
  const offset = zone
    ? (zone[1] === "-" ? -1 : 1) * (Number(zone[2]) * 60 + Number(zone[3]))
    : value.trim().endsWith("Z")
      ? 0
      : now.offsetMinutes;
  return { ms, offset };
}

const earliest = (values: Reset[]) =>
  values.reduce<Reset | undefined>((a, b) => (!a || b.ms < a.ms ? b : a), undefined);
const latest = (values: Reset[]) =>
  values.reduce<Reset | undefined>((a, b) => (!a || b.ms > a.ms ? b : a), undefined);
const future = (values: readonly (YamlValue | undefined)[], now: m.Now) =>
  values.flatMap((v) => {
    const dt = parsed(v, now);
    return dt && dt.ms > now.ms ? [dt] : [];
  });

function scopeReset(scope: YamlMap, fallback: readonly (YamlValue | undefined)[], now: m.Now) {
  const windows = maps(scope.get("windows"));
  const closed = windows.filter((w) => w.get("status") === "exhausted");
  const resets = closed.map((w) => parsed(w.get("resets_at"), now));
  if (resets.some((d) => !d)) return undefined;
  const lock = scope.get("exhausted_until");
  const raw = m.truthy(lock) ? lock : closed.length ? undefined : scope.get("resets_at");
  const dt = latest([...resets.flatMap((d) => (d ? [d] : [])), ...future([raw], now)]);
  return dt && dt.ms > now.ms ? dt : windows.length ? undefined : earliest(future(fallback, now));
}

function blockedUntil(
  pool: YamlMap,
  group: YamlMap | undefined,
  now: m.Now,
  states: readonly [string, string],
  lock: Reset | undefined,
  low: boolean,
) {
  const [ps, gs] = states;
  const resets = lock ? [lock] : [];
  const poolTimes = ["exhausted_until", "resets_at", "resets", "renews"].map((k) => pool.get(k));
  if (group && gs === "exhausted") {
    const reset = scopeReset(group, [group.get("resets_at"), ...poolTimes.slice(2)], now);
    if (!reset) return undefined;
    resets.push(reset);
  }
  if (ps === "exhausted") {
    const reset = scopeReset(pool, poolTimes, now);
    if (reset) resets.push(reset);
    else if (maps(pool.get("windows")).length || gs !== "exhausted" || !partitions(pool))
      return undefined;
  }
  return (
    latest(resets) ??
    (low ? earliest(future([group?.get("resets_at"), ...poolTimes], now)) : undefined)
  );
}

export function scanFollowupQuota(
  assets: YamlMap,
  catalog: YamlMap,
  available: readonly string[] | undefined,
  now: m.Now,
): {
  check: (
    need: string,
    low: boolean,
  ) => { matched: boolean; usable: boolean; reset: Reset | undefined };
  exposed: readonly YamlMap[] | undefined;
} {
  if (m.truthy(preference(assets, "approved_emergency")))
    throw new m.Defer("followup emergency approvals");
  const resolve = m.resolver(catalog);
  const avoid = m.avoidMatch(assets, resolve);
  const floors = m.tierFloors(assets);
  const emergency = m.emergencyEfforts(catalog);
  const offers: readonly { pair: string; group?: YamlMap }[] =
    available?.map((pair) => ({ pair })) ?? assetOffers(assets, catalog, false);
  const rows = pools(assets);
  const canonical = (id: string) => resolvePoolIdForHarness(assets, id);
  const exposed = available === undefined ? undefined : new Array<YamlMap>();
  const candidates = offers.flatMap((offer) => {
    const [provider, mid] = offerParts(offer.pair);
    const id = canonical(provider),
      pool = providerConfig(rows, id) ?? new Map<string, YamlValue>();
    const model = offer.group ? resolve(mid, false, true)[0] : offerModel(resolve, mid, pool);
    if (model) exposed?.push(model);
    const { status } = m.scopeState(pool, now);
    if (
      !model ||
      m.truthy(pool.get("pay_per_use")) ||
      model.get("cost") === "emergency" ||
      model.get("rating") === "unrated"
    )
      return [];
    const group = offer.group ?? m.modelGroup(pool, mid, model);
    const name = group && realGroup(group) ? group.get("name") : undefined;
    const blocked = m.instanceBlocked(pool, emergency, mid, model, resolve);
    const option = {
      model,
      blocked,
      provider: id,
      group: m.truthy(name) ? textOf(name, "a group name") : undefined,
    };
    const policy = m.modelPolicy(pool, mid, model, group, avoid);
    const usablePolicy =
      available === undefined ? policy : m.modelPolicy(pool, mid, model, undefined, avoid);
    return [{ pool, status, group, model, mid, option, policy, usablePolicy }];
  });
  const check = (need: string, failOnLow: boolean) => {
    const slash = need.indexOf("/");
    const scoped =
      need.toLowerCase().startsWith("provider:") && slash > 0
        ? `provider:${canonical(need.slice(9, slash))}${need.slice(slash)}`
        : need;
    const resets: Reset[] = [];
    let matched = false;
    for (const { pool, status, group, model, mid, option, policy, usablePolicy } of candidates) {
      if (!matches(scoped, option, floors)) continue;
      const gs = group ? m.scopeState(group, now).status : "ok";
      const lock = m.modelLock(group, mid, model, now);
      const low = failOnLow && (status === "low" || gs === "low");
      if (
        usablePolicy !== "avoid" &&
        !low &&
        status !== "exhausted" &&
        gs !== "exhausted" &&
        (!lock || lock.expired)
      )
        return { matched: true, usable: true, reset: undefined };
      if (policy === "avoid") continue;
      matched = true;
      const times = group?.get("exhausted_models");
      const lockTime =
        times instanceof Map
          ? future([...times.values()], now).find((v) => v.ms === lock?.until)
          : undefined;
      const reset = blockedUntil(pool, group, now, [status, gs], lockTime, low);
      if (reset) resets.push(reset);
    }
    return { matched, usable: false, reset: earliest(resets) };
  };
  return { check, exposed };
}

export function resetText(reset: Reset, margin = 0, full = false): string {
  const { ms, offset } = reset;
  const local = new Date(ms + offset * 60_000 + margin).toISOString();
  const part = (n: number) => String(n).padStart(2, "0");
  const fraction = full && ms % 1000 ? local.slice(19, 23) + "000" : "";
  return (
    local.slice(0, 19) +
    fraction +
    (offset < 0 ? "-" : "+") +
    part(Math.floor(Math.abs(offset) / 60)) +
    ":" +
    part(Math.abs(offset) % 60)
  );
}
