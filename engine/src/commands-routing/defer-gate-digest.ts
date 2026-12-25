// Clock stamp, input digest, and plain-assets / coordinator guards for plain `orch.py defer`.
import { createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import process from "node:process";

import { pyDumpsCompact as dump } from "../commands/landing/forge/executable.ts";
import { PyFloat } from "../commands/landing/forge/py-json.ts";
import { flagStamp, localStamp } from "../commands/ledger/clock.ts";
import type { YamlMap, YamlValue } from "../core/yaml.ts";
import type { Catalog } from "../reviewer-selection/entry.ts";
import { deferNow, type RoutingEnv } from "./types.ts";

const RESET_KEYS = ["resets_at", "window", "windows", "used_percent"];
const REQUEST_KEYS =
  "role complexity risk coordination available review_discovery implementer ui prefer_family fallback below_tier current phase ladder max_escalations fail_on_low exclude_provider exclude_model no_queue pool_busy pool_cap".split(
    " ",
  );

export type DigestRequest = {
  role: string;
  complexity: string;
  risk: string;
  coordination: string;
  implementer: string;
  poolCap: number;
  pairs: readonly string[];
};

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

function sortJson(v: unknown, allowFloats: boolean): string {
  if (v === null || v === undefined || typeof v === "boolean") return JSON.stringify(v ?? null);
  if (typeof v === "string") return dump(v);
  if (typeof v === "number") {
    if (!Number.isFinite(v) || Object.is(v, -0)) deferNow("non-finite or -0 in digest");
    if (Number.isInteger(v)) return Number.isSafeInteger(v) ? String(v) : deferNow("unsafe int");
    return allowFloats ? dump(new PyFloat(v)) : deferNow("float in assets digest");
  }
  if (Array.isArray(v)) return `[${v.map((x) => sortJson(x, allowFloats)).join(",")}]`;
  if (!(v instanceof Map)) deferNow("non-JSON value in digest");
  const keys = [...v.keys()].map(String).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (keys.some((k) => Array.from(k).length !== k.length)) deferNow("astral key in digest");
  return `{${keys.map((k) => `${dump(k)}:${sortJson(v.get(k), allowFloats)}`).join(",")}}`;
}

export function inputDigest(c: DigestRequest, assets: YamlMap | null, catalog: Catalog): string {
  const req = new Map<string, unknown>(REQUEST_KEYS.map((k) => [k, null]));
  req
    .set("role", c.role || null)
    .set("complexity", c.complexity || null)
    .set("risk", c.risk || null);
  req
    .set("implementer", c.implementer || null)
    .set("available", c.pairs.join(","))
    .set("ui", false);
  req.set("coordination", c.coordination === "" ? null : Number(c.coordination));
  req.set("pool_cap", c.poolCap);
  const sub = new Map<string, YamlValue>();
  for (const k of ["providers", "preferences"])
    if (assets?.has(k) === true) sub.set(k, assets.get(k) as YamlValue);
  const body = `{"assets":${sortJson(sub, false)},"models":${sortJson(catalog.get("models") ?? null, true)},"request":${sortJson(req, false)}}`;
  return createHash("sha256").update(body).digest("hex");
}

function noFloat(v: YamlValue): void {
  if (typeof v === "number" && (!Number.isSafeInteger(v) || Object.is(v, -0)))
    deferNow("float in assets");
  if (Array.isArray(v)) for (const x of v) noFloat(x);
  if (v instanceof Map) for (const x of v.values()) noFloat(x);
}

export function requirePlainAssets(assets: YamlMap | null): void {
  if (assets === null) return;
  const fu = assets.get("followups");
  if (Array.isArray(fu) && fu.length > 0) deferNow("assets has followups");
  const prefs = assets.get("preferences");
  if (prefs instanceof Map) {
    noFloat(prefs);
    if (prefs.has("implementer_family") || prefs.has("orchestrator")) deferNow("unsupported pref");
    if ((prefs.get("below_tier") ?? "stage") !== "stage") deferNow("non-default below_tier");
    if ((prefs.get("ui_fallback") ?? "proceed") !== "proceed") deferNow("non-default ui_fallback");
  }
  const providers = assets.get("providers");
  if (!Array.isArray(providers)) return;
  noFloat(providers);
  for (const p of providers) {
    if (!(p instanceof Map)) continue;
    const mc = p.get("max_concurrent");
    if ((typeof mc === "number" && mc > 0) || p.get("manual_reset") === true)
      deferNow("provider cap or reset");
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
