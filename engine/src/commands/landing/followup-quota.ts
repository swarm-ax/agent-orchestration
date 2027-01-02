import { partitions } from "../../commands-routing/reviewer-pacing.ts";
import type { YamlMap, YamlValue } from "../../core/yaml.ts";
import { matches, fieldText } from "../../outcomes/need-match.ts";
import { pythonRegex } from "../../parity/regex.ts";
import * as m from "../../reviewer-selection/entry.ts";
import { pools, providerConfig } from "../../reviewer-selection/exposed.ts";
import { offerModel } from "../../reviewer-selection/offers.ts";
import { assetOffers } from "../assets/followup-pools.ts";
import * as readiness from "../assets/followups-readiness.ts";
type Reset = { ms: number; offsetMicros: number };
type Limit = { ps: string; gs: string; lock: Reset | undefined; low: boolean };
type Pool = YamlMap | undefined;
type QuotaOffer = { pair: string; group: Pool };
type Readiness = { matched: boolean; usable: boolean; reset: Reset | undefined };
const maps = (v: unknown): YamlMap[] => (Array.isArray(v) ? v.filter((g) => g instanceof Map) : []);
const calendar = pythonRegex("^[0-9]{4}-?[0-9]{2}-?[0-9]{2}");
function parsed(value: YamlValue | undefined, now: m.Now): Reset | undefined {
  if (typeof value !== "string" || !calendar.test(value.trim())) return undefined;
  return m.parseTimeWithOffset(value, now);
}
const pickReset = (values: Reset[], latest = false) =>
  values.reduce<Reset | undefined>(
    (a, b) => (!a || (latest ? b.ms > a.ms : b.ms < a.ms) ? b : a),
    undefined,
  );
const timestamps = (values: readonly (YamlValue | undefined)[], now: m.Now) =>
  values.map((v) => parsed(v, now)).filter((d): d is Reset => d !== undefined);
const future = (values: readonly (YamlValue | undefined)[], now: m.Now) =>
  timestamps(values, now).filter((d) => d.ms > now.ms);
function scopeReset(scope: YamlMap, fallback: readonly (YamlValue | undefined)[], now: m.Now) {
  const windows = maps(scope.get("windows"));
  const closed = windows.filter((w) => w.get("status") === "exhausted");
  const values = closed.map((w) => w.get("resets_at"));
  const resets = timestamps(values, now);
  if (resets.length !== closed.length) return undefined;
  const lock = scope.get("exhausted_until");
  const raw = m.truthy(lock) ? lock : closed.length ? undefined : scope.get("resets_at");
  const dt = pickReset(resets.concat(future([raw], now)), true);
  return dt && dt.ms > now.ms ? dt : windows.length ? undefined : pickReset(future(fallback, now));
}
function blockedUntil(pool: YamlMap, group: Pool, now: m.Now, limit: Limit) {
  const { ps, gs, lock, low } = limit;
  const hints = [pool.get("resets"), pool.get("renews")];
  const poolTimes = [pool.get("exhausted_until"), pool.get("resets_at"), ...hints];
  const groupTimes = [group?.get("resets_at"), ...hints];
  const g = group && gs === "exhausted" ? scopeReset(group, groupTimes, now) : undefined;
  const p = ps === "exhausted" ? scopeReset(pool, poolTimes, now) : undefined;
  if (gs === "exhausted" && !g) return undefined;
  const mirrored = g !== undefined && !maps(pool.get("windows")).length && partitions(pool);
  if (ps === "exhausted" && !p && !mirrored) return undefined;
  const reset = pickReset(
    [lock, g, p].filter((x): x is Reset => x !== undefined),
    true,
  );
  return (
    reset ?? (low ? pickReset(future([group?.get("resets_at"), ...poolTimes], now)) : undefined)
  );
}
export function scanFollowupQuota(
  assets: YamlMap,
  catalog: YamlMap,
  available: readonly string[] | undefined,
  now: m.Now,
): { check: (need: string, low: boolean) => Readiness; exposed: readonly YamlMap[] | undefined } {
  const resolve = m.resolver(catalog);
  const avoid = m.avoidMatch(assets, resolve);
  const emergencyAccess = m.standingEmergencyAccess(assets, catalog, now);
  const offers =
    available === undefined
      ? assetOffers(assets, catalog).map(({ pair, group }): QuotaOffer => ({ pair, group }))
      : available.map((pair): QuotaOffer => ({ pair, group: undefined }));
  const view = m.checkedView(assets);
  const rows = pools(view.assets);
  const canonical = view.poolId;
  const exposed = available === undefined ? undefined : new Array<YamlMap>();
  const candidates = offers.flatMap((offer) => {
    const [provider, mid] = readiness.offerParts(offer.pair);
    const id = canonical(provider),
      pool = providerConfig(rows, id) ?? new Map<string, YamlValue>();
    const model = offer.group ? resolve(mid, false, true)[0] : offerModel(resolve, mid, pool);
    if (model) exposed?.push(model);
    if (!model || m.truthy(pool.get("pay_per_use"))) return [];
    const access = emergencyAccess(model, provider, canonical);
    if (!access.allowed || model.get("rating") === "unrated") return [];
    const group = offer.group ?? m.modelGroup(pool, mid, model);
    const name = group && readiness.realGroup(group) ? group.get("name") : undefined;
    const groupName = group !== undefined && m.truthy(name) ? fieldText(group, "name") : undefined;
    const blocked = m.instanceBlocked(pool, access.blocked, mid, model, resolve);
    const option = { model, blocked, provider: id, group: groupName };
    const policy = m.modelPolicy(pool, mid, model, group, avoid);
    const usablePolicy =
      available === undefined ? policy : m.modelPolicy(pool, mid, model, undefined, avoid);
    return [{ pool, group, model, mid, option, policy, usablePolicy }];
  });
  const floors = m.tierFloors(assets);
  const check = (need: string, failOnLow: boolean) => {
    const slash = need.indexOf("/");
    const scoped =
      need.toLowerCase().startsWith("provider:") && slash > 0
        ? `provider:${canonical(need.slice(9, slash))}${need.slice(slash)}`
        : need;
    let matched = false;
    const resets: Reset[] = [];
    for (const { pool, group, model, mid, option, policy, usablePolicy } of candidates) {
      if (!matches(scoped, option, floors)) continue;
      const { status } = m.scopeState(pool, now);
      const gs = group ? m.scopeState(group, now).status : "ok";
      const lock = m.modelLock(group, mid, model, now);
      const low = failOnLow && (status === "low" || gs === "low");
      const exhausted =
        status === "exhausted" ||
        gs === "exhausted" ||
        (lock?.until !== undefined && !lock.expired);
      if (usablePolicy !== "avoid" && !low && !exhausted)
        return { matched: true, usable: true, reset: undefined };
      if (policy === "avoid") continue;
      matched = true;
      const times = group?.get("exhausted_models");
      const raw = times instanceof Map ? [...times.values()] : [];
      const lockTime = future(
        raw.map((v): YamlValue | undefined => v),
        now,
      ).find((v) => v.ms === lock?.until);
      const reset = blockedUntil(pool, group, now, { ps: status, gs, lock: lockTime, low });
      if (reset) resets.push(reset);
    }
    return { matched, usable: false, reset: pickReset(resets) };
  };
  return { check, exposed };
}
function formatOffset(offsetMicros: number): string {
  const sign = offsetMicros < 0 ? "-" : "+";
  const abs = Math.abs(offsetMicros);
  const wholeSeconds = Math.floor(abs / 1_000_000);
  const micros = abs % 1_000_000;
  const two = (n: number) => String(n).padStart(2, "0");
  const base = `${sign}${two(Math.floor(wholeSeconds / 3600))}:${two(Math.floor((wholeSeconds % 3600) / 60))}`;
  const seconds = wholeSeconds % 60;
  if (seconds === 0 && micros === 0) return base;
  const frac = micros === 0 ? "" : `.${String(micros).padStart(6, "0")}`;
  return `${base}:${two(seconds)}${frac}`;
}
export function resetText(reset: Reset, margin = 0, full = false): string {
  const wallMicros = Math.round((reset.ms + margin) * 1000 + reset.offsetMicros);
  const wallMs = Math.floor(wallMicros / 1000);
  const subMs = wallMicros - wallMs * 1000;
  const clock = new Date(wallMs).toISOString();
  const msPart = clock.slice(20, 23);
  const fraction =
    full && (msPart !== "000" || subMs !== 0) ? `.${msPart}${String(subMs).padStart(3, "0")}` : "";
  return clock.slice(0, 19) + fraction + formatOffset(reset.offsetMicros);
}
