import { basename } from "node:path";

import { shellQuote } from "../../commands-dispatch/pycompat.ts";
import { preference } from "../../core/assets.ts";
import { strip, type YamlMap, type YamlValue } from "../../core/yaml.ts";
import { effectiveAssets, type HarnessAssets } from "../../host/harness-view.ts";
import { openThread } from "../../host/thread.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { casefold } from "../../plan-catalog/states.ts";
import { approvalExpiry } from "../../reviewer-selection/quota.ts";

const unprintable = pythonRegex(String.raw`[\p{C}\p{Zl}\p{Zp}]|(?! )\p{Zs}`);

function shown(value: string, limit: number): string {
  const chars = Array.from(value);
  return chars.length <= limit ? value : chars.slice(0, limit - 1).join("") + "…";
}

function asciiBody(value: string): string {
  const quote = value.includes("'") && !value.includes('"') ? '"' : "'";
  const escapes: Record<string, string> = { "\\": "\\\\", "\n": "\\n", "\r": "\\r", "\t": "\\t" };
  return Array.from(value)
    .map((char) => {
      if (char === quote) return "\\" + char;
      const code = char.codePointAt(0) ?? 0;
      if (code >= 0x20 && code <= 0x7e) return escapes[char] ?? char;
      const width = code < 0x100 ? 2 : code < 0x10000 ? 4 : 8;
      return (
        escapes[char] ??
        (width === 2 ? "\\x" : width === 4 ? "\\u" : "\\U") + code.toString(16).padStart(width, "0")
      );
    })
    .join("");
}

export type DefaultTier = {
  provider: string;
  path: string;
  profile: string | undefined;
  claude?: boolean;
  tier: string;
};

export function tierView(ctx: Parameters<typeof openThread>[0], assets: YamlMap): HarnessAssets {
  return effectiveAssets(assets, openThread(ctx).harness);
}

export function tierPool(view: HarnessAssets, provider: string): YamlMap | undefined {
  const canonical = view.canonicalProvider(provider);
  const rows = view.assets.get("providers");
  const pool = Array.isArray(rows)
    ? rows.find((row) => row instanceof Map && row.get("id") === canonical)
    : undefined;
  return pool instanceof Map ? pool : undefined;
}

export function standardTier(tier: string, configured: YamlValue | undefined): boolean {
  const value = casefold(strip(tier));
  const names = Array.isArray(configured) ? configured : ["default", "standard", "auto"];
  return value === "" || names.some((name) => typeof name === "string" && casefold(name) === value);
}

function rank(tier: string): number {
  const label = casefold(strip(tier));
  return label === "ultrafast" ? 2 : label === "fast" || label === "priority" ? 1 : 0;
}

type Grant = { tier: number; timed: boolean; active: boolean; at: number; expiry: string };

function isoformat(raw: string): string {
  const zone = raw.endsWith("Z") || raw.endsWith("-00:00") ? "+00:00" : raw.slice(-6);
  const local = raw.slice(0, -(raw.endsWith("Z") ? 1 : 6));
  const fraction = local.slice(20).padEnd(6, "0");
  return local.slice(0, 19) + (fraction === "000000" ? "" : "." + fraction) + zone;
}

function grantsFor(
  assets: YamlMap,
  provider: string,
  now: number,
  canonical: (id: string) => string,
): Grant[] | undefined {
  const approvals = preference(assets, "approved_fast");
  const pool = canonical(provider);
  const grants: Grant[] = [];
  for (const entry of Array.isArray(approvals) ? approvals : []) {
    const target = entry instanceof Map ? entry.get("target") : entry;
    if (typeof target !== "string" || canonical(target) !== pool) continue;
    const grant = readGrant(entry, now);
    if (grant === undefined) return undefined;
    grants.push(grant);
  }
  return grants;
}

function readGrant(entry: YamlValue, now: number): Grant | undefined {
  const when = entry instanceof Map ? entry.get("when") : undefined;
  const until = entry instanceof Map ? entry.get("until") : undefined;
  const date = typeof until === "string" ? until : undefined;
  const at = approvalExpiry(date);
  const active = until === undefined || (at !== undefined && now < at);
  if (active && when instanceof Map && when.size === 1 && when.has("min_headroom"))
    return undefined;
  return {
    tier: entry instanceof Map && entry.get("tier") === "ultrafast" ? 2 : 1,
    timed: until !== undefined,
    active: active && (!(when instanceof Map) || when.size === 0),
    at: at ?? 0,
    expiry: at === undefined || date === undefined ? "" : isoformat(date),
  };
}

export function capped(lines: string[], full: boolean): string[] {
  return full || lines.length <= 10
    ? lines
    : [...lines.slice(0, 10), `… ${String(lines.length - 10)} more (rerun with --full)`];
}

export function tierReport(
  defaults: readonly DefaultTier[],
  view: HarnessAssets,
  now: number,
  full: boolean,
): { notes: string[]; actions: string[] } | undefined {
  if (defaults.length === 0) return { notes: [], actions: [] };
  const canonicalProvider = (id: string) => view.canonicalProvider(id);
  const notes = new Set<string>();
  const actions = new Set<string>();
  for (const setting of defaults) {
    const { provider } = setting;
    const pool = tierPool(view, provider);
    const standing = pool?.get("service_tier") === "fast" ? 1 : 0;
    const grants = grantsFor(view.assets, provider, now, canonicalProvider);
    if (grants === undefined) return undefined;
    const line = tierLine(setting, standing, grants);
    if (line.note !== undefined) notes.add(line.note);
    if (line.action !== undefined) actions.add(line.action);
  }
  const repairs = [...actions];
  return {
    notes: capped([...notes], full),
    actions:
      repairs.length < 2
        ? repairs.map((repair) => "action: " + repair)
        : [
            ...capped(
              repairs.map((repair) => "note: " + repair),
              full,
            ),
            "action: apply the service-tier changes listed above",
          ],
  };
}

function tierLine(
  { provider, path, profile, tier, claude }: DefaultTier,
  standing: number,
  grants: Grant[],
): { note?: string; action?: string } {
  let expiry: Grant | undefined;
  for (const grant of grants)
    if (grant.expiry !== "" && (expiry === undefined || grant.at > expiry.at)) expiry = grant;
  const label = shown(provider, 70);
  const quoted = shellQuote(unprintable.test(path) ? asciiBody(path) : path);
  const location = Array.from(quoted).length > 140 ? `<${basename(path)} for ${label}>` : quoted;
  const need = rank(tier);
  if (
    need > 0 &&
    (standing >= need || grants.some((grant) => grant.active && grant.tier >= need))
  ) {
    const permanent =
      standing >= need ||
      grants.some((grant) => grant.active && !grant.timed && grant.tier >= need);
    const expires =
      expiry !== undefined && !permanent ? `; approval ${label} expires ${expiry.expiry}` : "";
    const value = unprintable.test(tier) ? "<fast tier>" : shown(strip(tier), 48);
    return {
      note: `note: ${location} sets ${value} globally${expires}; apply fast per dispatch instead`,
    };
  } else {
    const field =
      claude === true
        ? "fastMode"
        : profile === undefined
          ? "service_tier"
          : `profiles.${shown(unprintable.test(profile) ? asciiBody(profile) : profile, 50)}.service_tier`;
    const reason =
      expiry === undefined
        ? `unapproved fast tier for ${label}`
        : `approval for ${label} expired at ${expiry.expiry}`;
    return {
      action: `restore ${location} ${field} to ${claude === true ? "false" : "default"} (${reason})`,
    };
  }
}
