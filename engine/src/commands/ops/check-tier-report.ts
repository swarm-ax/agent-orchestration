import { basename } from "node:path";

import { shellQuote } from "../../commands-dispatch/pycompat.ts";
import { preference } from "../../core/assets.ts";
import type { YamlMap } from "../../core/yaml.ts";
import { strip } from "../../core/yaml.ts";
import { effectiveAssets } from "../../host/harness-view.ts";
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
      if (code >= 0x20 && code <= 0x7e) return char;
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
  tier: string;
};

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
    const when = entry instanceof Map ? entry.get("when") : undefined;
    const until = entry instanceof Map ? entry.get("until") : undefined;
    const date = typeof until === "string" ? until : undefined;
    const at = approvalExpiry(date);
    const active = until === undefined || (at !== undefined && now < at);
    if (active && when instanceof Map && when.size === 1 && when.has("min_headroom"))
      return undefined;
    grants.push({
      tier: entry instanceof Map && entry.get("tier") === "ultrafast" ? 2 : 1,
      timed: until !== undefined,
      active: active && (!(when instanceof Map) || when.size === 0),
      at: at ?? 0,
      expiry: at === undefined || date === undefined ? "" : isoformat(date),
    });
  }
  return grants;
}

function capped(lines: string[], full: boolean): string[] {
  return full || lines.length <= 10
    ? lines
    : [...lines.slice(0, 10), `… ${String(lines.length - 10)} more (rerun with --full)`];
}

export function tierReport(
  defaults: readonly DefaultTier[],
  assets: YamlMap,
  now: number,
  full: boolean,
): { notes: string[]; actions: string[] } | undefined {
  if (defaults.length === 0) return { notes: [], actions: [] };
  const view = effectiveAssets(assets, undefined);
  const canonicalProvider = (id: string) => view.canonicalProvider(id);
  const rows = view.assets.get("providers");
  const notes = new Set<string>();
  const actions = new Set<string>();
  for (const { provider, path, profile, tier } of defaults) {
    const pool = Array.isArray(rows)
      ? rows.find((row) => row instanceof Map && row.get("id") === canonicalProvider(provider))
      : undefined;
    const standing = pool instanceof Map && pool.get("service_tier") === "fast" ? 1 : 0;
    const grants = grantsFor(assets, provider, now, canonicalProvider);
    if (grants === undefined) return undefined;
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
      notes.add(
        `note: ${location} sets ${value} globally${expires}; apply fast per dispatch instead`,
      );
    } else {
      const field =
        profile === undefined
          ? "service_tier"
          : `profiles.${shown(unprintable.test(profile) ? asciiBody(profile) : profile, 50)}.service_tier`;
      const reason =
        expiry === undefined
          ? `unapproved fast tier for ${label}`
          : `approval for ${label} expired at ${expiry.expiry}`;
      actions.add(`restore ${location} ${field} to default (${reason})`);
    }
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
