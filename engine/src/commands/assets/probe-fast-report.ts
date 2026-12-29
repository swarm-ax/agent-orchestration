// The notes and restore actions `probe` prints for default fast tiers, weighed against the grants
// (`_fast_default_actions` and `_print_tier_actions` in orch_usage_tiers.py).
import { basename } from "node:path";

import { preference, strip, type YamlMap } from "../../core/entry.ts";
import { casefold } from "../../plan-catalog/states.ts";
import { pools, providerConfig } from "../../reviewer-selection/entry.ts";
import { boundGrantActive } from "../ops/check-approval-scopes.ts";
import { headroomAllows } from "./followups-approvals.ts";
import { approvalDeadline, invalidReset, POOL_ID, validFields } from "./probe-approvals.ts";
import { resolvePoolId, type FastTierDefault } from "./probe-fast-tier.ts";
import { formatProbeOutput, shellQuote, type ProbeEmit } from "./probe-live-args.ts";
import { cpLen, isPyPrintable, pyAsciiInner, pyShown } from "./probe-text.ts";

const LINE_MAX = 350;
// `SERVICE_TIERS.index` of each tier a settings file or a grant can name; 0 is the default tier.
const RANKS = new Map([
  ["priority", 1],
  ["fast", 1],
  ["ultrafast", 2],
]);

type Grant = {
  readonly entry: YamlMap | undefined;
  readonly rank: number;
  readonly end: ReturnType<typeof approvalDeadline>;
};
export type FastTierReport = { readonly notes: string[]; readonly actions: string[] };

/** The valid `approved_fast` entries for a pool, active or not. */
function poolGrants(assets: YamlMap, id: string): Grant[] {
  const entries = preference(assets, "approved_fast");
  const grants: Grant[] = [];
  for (const item of Array.isArray(entries) ? entries : []) {
    const entry = item instanceof Map ? item : undefined;
    const target = entry === undefined ? item : entry.get("target");
    if (typeof target !== "string" || !POOL_ID.test(target)) continue;
    if (entry !== undefined && (invalidReset(entry) || !validFields(entry, true))) continue;
    const end = approvalDeadline(entry?.get("until"));
    if (entry?.has("until") === true && end === undefined && entry.get("until") !== "next-reset")
      continue;
    if (resolvePoolId(assets, target) !== id) continue;
    grants.push({ entry, rank: entry?.get("tier") === "ultrafast" ? 2 : 1, end });
  }
  return grants;
}

/** `_fast_approved(...)`; without `nowMs`, only grants that never expire count. */
function approved(
  assets: YamlMap,
  id: string,
  grants: readonly Grant[],
  tier: string,
  nowMs?: number,
): boolean {
  const wanted = RANKS.get(casefold(strip(tier)));
  if (wanted === undefined) return false;
  const pool = providerConfig(pools(assets), id);
  if (wanted === 1 && pool?.get("service_tier") === "fast") return true;
  const nowMicros =
    nowMs === undefined
      ? undefined
      : BigInt(Math.trunc(nowMs)) * 1000n + BigInt(Math.round((nowMs % 1) * 1000));
  return grants.some(
    ({ entry, rank, end }) =>
      rank >= wanted &&
      (entry?.get("until") === "next-reset"
        ? nowMs !== undefined && boundGrantActive(entry, assets, id, nowMs)
        : end === undefined || (nowMicros !== undefined && nowMicros < end.micros)) &&
      (entry === undefined || headroomAllows(entry, pool)),
  );
}

function reportLocation(path: string, label: string): string {
  const short = `<${basename(path)} for ${label}>`;
  // Neither escaping nor shell quoting can shorten a path.
  if (cpLen(path) > 140) return short;
  const quoted = shellQuote(isPyPrintable(path) ? path : pyAsciiInner(path));
  return cpLen(quoted) > 140 ? short : quoted;
}

/** `_fast_default_actions(catalog, assets, now, defaults)`: its notes and restore actions. */
export function fastTierReport(
  defaults: readonly FastTierDefault[],
  assets: YamlMap,
  nowMs: number,
): FastTierReport {
  const notes = new Set<string>();
  const actions = new Set<string>();
  for (const { provider, path, field, standard, tier } of defaults) {
    const id = resolvePoolId(assets, provider);
    const grants = poolGrants(assets, id);
    const label = pyShown(provider, 70);
    const location = reportLocation(path, label);
    let expiry: Grant["end"];
    for (const { end } of grants)
      if (end !== undefined && (expiry === undefined || end.micros > expiry.micros)) expiry = end;
    if (!approved(assets, id, grants, tier, nowMs)) {
      const reason =
        expiry === undefined
          ? `unapproved fast tier for ${label}`
          : `approval for ${label} expired at ${expiry.iso}`;
      actions.add(`restore ${location} ${field} to ${standard} (${reason})`);
      continue;
    }
    const until =
      expiry !== undefined && !approved(assets, id, grants, tier)
        ? `; approval ${label} expires ${expiry.iso}`
        : "";
    const value = isPyPrintable(tier) ? pyShown(strip(tier), 48) : "<fast tier>";
    notes.add(`note: ${location} sets ${value} globally${until}; apply fast per dispatch instead`);
  }
  return { notes: [...notes], actions: [...actions] };
}

/** The report's lines and the final action (`_print_tier_actions(actions, then=decision)`). */
export function fastTierLines(report: FastTierReport, decision: string, full: boolean): string[] {
  const capped = (lines: readonly string[]): string[] =>
    formatProbeOutput(
      lines.map((text): ProbeEmit => ({ text, compact: true })),
      full,
    );
  const notes = capped(report.notes);
  const { actions } = report;
  const [first] = actions;
  if (first === undefined) return [...notes, `action: ${decision}`];
  if (actions.length > 1)
    return [
      ...notes,
      ...capped(actions.map((action) => `note: ${action}`)),
      `next: ${decision}`,
      "action: apply the service-tier changes listed above; then follow the next step",
    ];
  const joined = `action: ${first}; then ${decision}`;
  return cpLen(joined) > LINE_MAX
    ? [...notes, `next: ${decision}`, `action: ${first}`]
    : [...notes, joined];
}
