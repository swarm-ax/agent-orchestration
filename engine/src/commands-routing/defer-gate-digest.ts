// Clock stamp, input digest, and plain-assets / coordinator guards for plain `orch.py defer`.
import { createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import process from "node:process";

import { pyDumpsCompact as dump } from "../commands/landing/forge/executable.ts";
import { PyFloat } from "../commands/landing/forge/py-json.ts";
import { flagStamp, localStamp } from "../commands/ledger/clock.ts";
import type { YamlMap, YamlValue } from "../core/yaml.ts";
import { catalogScalar, type Catalog } from "../reviewer-selection/entry.ts";
import type { DeferCall } from "./defer-gate.ts";
import { deferNow, type RoutingEnv } from "./types.ts";

const RESET_KEYS = ["resets_at", "window", "windows", "used_percent"];
const REQUEST_KEYS =
  "role complexity risk coordination available review_discovery implementer ui prefer_family fallback below_tier current phase ladder max_escalations fail_on_low exclude_provider exclude_model no_queue pool_busy pool_cap".split(
    " ",
  );

function byCodePoint(left: string, right: string): number {
  const a = Array.from(left, (c) => c.codePointAt(0) ?? 0);
  const b = Array.from(right, (c) => c.codePointAt(0) ?? 0);
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const difference = (a[i] ?? 0) - (b[i] ?? 0);
    if (difference !== 0) return difference;
  }
  return a.length - b.length;
}

export function deferStamp(nowFlag: string | undefined, env: RoutingEnv): string {
  if (nowFlag === undefined && env.env.TZ !== process.env.TZ)
    deferNow("the time zone needs Python");
  return nowFlag === undefined ? localStamp(new Date()) : flagStamp(nowFlag);
}

export function stampNow(stamp: string): { ms: number; offsetMinutes: number } {
  const zone = stamp.slice(19);
  const mins = Number(zone.slice(1, 3)) * 60 + Number(zone.slice(4, 6));
  return { ms: Date.parse(stamp), offsetMinutes: zone.startsWith("-") ? -mins : mins };
}

export function sortJson(v: unknown, allowFloats: boolean): string {
  if (v === null || v === undefined || typeof v === "boolean") return JSON.stringify(v ?? null);
  if (typeof v === "string") return dump(v);
  if (v instanceof PyFloat) return dump(v);
  if (typeof v === "number") {
    if (!Number.isFinite(v) || Object.is(v, -0)) deferNow("non-finite or -0 in digest");
    if (Number.isInteger(v)) return Number.isSafeInteger(v) ? String(v) : deferNow("unsafe int");
    return allowFloats ? dump(new PyFloat(v)) : deferNow("float in assets digest");
  }
  const scalar = (parent: object, key: string, value: unknown): string =>
    sortJson(allowFloats ? catalogScalar(parent, key, value) : value, allowFloats);
  if (Array.isArray(v)) return `[${v.map((x, i) => scalar(v, String(i), x)).join(",")}]`;
  if (!(v instanceof Map)) deferNow("non-JSON value in digest");
  const keys = [...v.keys()].map(String).sort(byCodePoint);
  return `{${keys.map((k) => `${dump(k)}:${scalar(v, k, v.get(k))}`).join(",")}}`;
}

export function inputDigest(c: DeferCall, assets: YamlMap | null, catalog: Catalog): string {
  const req = new Map<string, unknown>();
  req.set("role", c.role || null).set("complexity", c.complexity || null);
  req.set("risk", c.risk || null).set("implementer", c.implementer || null);
  req.set("available", c.available).set("ui", false).set("pool_cap", c.poolCap);
  req.set("pool_busy", c.poolBusy);
  req.set("coordination", c.coordination === "" ? null : Number(c.coordination));
  return requestDigest(req, assets, catalog, false);
}

/** @public Tests exercise Unicode digest ordering without the host's stricter YAML guard.
 * `_selection_gate_inputs`; `request` holds the fields that are not `None`. */
export function requestDigest(
  request: ReadonlyMap<string, unknown>,
  assets: YamlMap | null,
  catalog: Catalog,
  floats: boolean,
): string {
  const req = new Map<string, unknown>(REQUEST_KEYS.map((k) => [k, null]));
  request.forEach((value, key) => req.set(key, value));
  const sub = new Map<string, YamlValue>();
  for (const k of ["providers", "preferences"])
    if (assets?.has(k) === true) sub.set(k, assets.get(k) as YamlValue);
  const body = `{"assets":${sortJson(sub, floats)},"models":${sortJson(catalog.get("models") ?? null, true)},"request":${sortJson(req, false)}}`;
  return createHash("sha256").update(body).digest("hex");
}

export function requirePlainAssets(assets: YamlMap | null, implementer: boolean): void {
  if (assets === null) return;
  const fu = assets.get("followups");
  if (!implementer && Array.isArray(fu) && fu.length > 0) deferNow("assets has followups");
  const prefs = assets.get("preferences");
  if (prefs instanceof Map) {
    sortJson(prefs, false);
    if (prefs.has("implementer_family") || prefs.has("orchestrator")) deferNow("unsupported pref");
    if ((prefs.get("below_tier") ?? "stage") !== "stage") deferNow("non-default below_tier");
    if ((prefs.get("ui_fallback") ?? "proceed") !== "proceed") deferNow("non-default ui_fallback");
  }
  const providers = assets.get("providers");
  if (!Array.isArray(providers)) return;
  sortJson(providers, false);
  for (const p of providers) {
    if (!(p instanceof Map)) continue;
    if (implementer) continue;
    if (RESET_KEYS.some((k) => p.has(k))) deferNow("provider quota window");
    const gs = p.get("groups");
    if (Array.isArray(gs) && gs.some((g) => g instanceof Map && RESET_KEYS.some((k) => g.has(k))))
      deferNow("group quota window");
  }
}

export function requireCoordinatorQuiet(plansDir: string, env: RoutingEnv): void {
  const thread = (env.env.T3CODE_THREAD_ID ?? "").trim() || (env.env.CODEX_THREAD_ID ?? "").trim();
  if (thread === "") return;
  try {
    if (readdirSync(plansDir).length > 0) deferNow("coordinator approval routing with open plans");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") deferNow("plans directory unreadable");
  }
}
