import { basename } from "node:path";

import { shellQuote } from "../../commands-dispatch/pycompat.ts";
import { preference } from "../../core/assets.ts";
import { strip, type YamlMap, type YamlValue } from "../../core/yaml.ts";
import { effectiveAssets, type HarnessAssets } from "../../host/harness-view.ts";
import { openThread } from "../../host/thread.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { casefold } from "../../plan-catalog/states.ts";
import { headroomAllows } from "../assets/followups-approvals.ts";
import { approvalStamp, boundGrantActive } from "./check-approval-scopes.ts";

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

type Grant = {
  tier: number;
  timed: boolean;
  active: boolean;
  expiry: ReturnType<typeof approvalStamp>;
};

function grantsFor(view: HarnessAssets, provider: string, now: number): Grant[] {
  const approvals = preference(view.assets, "approved_fast");
  const canonical = view.canonicalProvider(provider);
  const pool = tierPool(view, provider);
  const grants: Grant[] = [];
  for (const entry of Array.isArray(approvals) ? approvals : []) {
    const target = entry instanceof Map ? entry.get("target") : entry;
    if (typeof target === "string" && view.canonicalProvider(target) === canonical)
      grants.push(readGrant(entry, view.assets, canonical, pool, now));
  }
  return grants;
}

function readGrant(
  entry: YamlValue,
  assets: YamlMap,
  canonical: string,
  pool: YamlMap | undefined,
  now: number,
): Grant {
  if (!(entry instanceof Map)) return { tier: 1, timed: false, active: true, expiry: undefined };
  const until = entry.get("until");
  const expiry = approvalStamp(until);
  const active =
    until === "next-reset"
      ? boundGrantActive(entry, assets, canonical, now)
      : until === undefined ||
        (expiry !== undefined && BigInt(Math.round(now * 1000)) < expiry.micros);
  return {
    tier: entry.get("tier") === "ultrafast" ? 2 : 1,
    timed: until !== undefined,
    active: active && headroomAllows(entry, pool),
    expiry,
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
  const notes = new Set<string>();
  const actions = new Set<string>();
  for (const setting of defaults) {
    const { provider } = setting;
    const pool = tierPool(view, provider);
    const standing = pool?.get("service_tier") === "fast" ? 1 : 0;
    const grants = grantsFor(view, provider, now);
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
  let expiry: Grant["expiry"];
  for (const grant of grants)
    if (grant.expiry !== undefined && (expiry === undefined || grant.expiry.micros > expiry.micros))
      expiry = grant.expiry;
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
      expiry !== undefined && !permanent ? `; approval ${label} expires ${expiry.iso}` : "";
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
        : `approval for ${label} expired at ${expiry.iso}`;
    return {
      action: `restore ${location} ${field} to ${claude === true ? "false" : "default"} (${reason})`,
    };
  }
}
