import { preference, type YamlMap, type YamlValue } from "../../core/entry.ts";
import { scopedLegacyRefs } from "../landing/legacy-item-refs.ts";
import { deferNow } from "../selection/types.ts";
import { orchCommand } from "../shared/orch-command.ts";
import { approvalAction, approvalReport, approvalWindowWarning } from "./check-approvals.ts";
import { escalationPreferences } from "./check-escalation.ts";
import { preferenceReport } from "./check-preference-report.ts";
import { plainPreferences } from "./check-prefs.ts";
import { providerReport } from "./check-provider-report.ts";
import { checkErrors, reportedRetroKey, retroReport } from "./check-retro-report.ts";
export { groupWarnings, plainAssets, rejected, transferring } from "./check-data.ts";

export function assetReport(
  assets: YamlMap,
  safe: YamlMap,
  example: YamlMap,
  catalog: YamlMap,
  path: string,
  full: boolean,
  tzpath: string | undefined,
): {
  projected: YamlMap;
  retro: string[];
  errors: string[];
  approvalProviders: string[];
  approvalWindows: string[];
} {
  if (tzpath !== undefined && typeof preference(assets, "ledger.daily_timezone") === "string")
    deferNow("custom time zone database needs the full check");
  const escalation = escalationPreferences(safe);
  const providers = providerReport(escalation.assets, path);
  const prefs = preferenceReport(providers.assets, path);
  if (escalation.namespace.length > 0 && prefs.scopes.length > 0)
    deferNow("inherited escalation namespace needs the full check");
  const approvals = approvalReport(assets, catalog);
  prefs.copy.delete("approved_emergency");
  prefs.copy.delete("approved_fast");
  const approvalPrefs = prefs.copy.get("approvals");
  if (approvalPrefs instanceof Map && approvalPrefs.has("reset_drop_margin")) {
    const rest = new Map<string, YamlValue>();
    approvalPrefs.forEach((value, key) => rest.set(key, value));
    rest.delete("reset_drop_margin");
    prefs.copy.set("approvals", rest);
  }
  const errors = [
    ...prefs.read,
    ...providers.errors,
    ...providers.layout,
    ...(scopedLegacyRefs(assets)
      ? ["assets: put preferences.review.legacy_item_refs in base assets.yaml"]
      : []),
    ...(providers.layout.length === 0 ? prefs.scopes.flatMap((scope) => scope.errors) : []),
    ...approvals.errors,
    ...escalation.namespace,
    ...prefs.errors,
    ...escalation.orchestrator,
    ...prefs.phase,
    ...escalation.phase,
    ...providers.fields,
  ];
  const retro = retroReport(assets, path, errors, full);
  for (const scope of [prefs.copy, ...prefs.scopes.map((overlay) => overlay.copy)]) {
    const value = scope.get("retro");
    scope.delete("retro");
    if (!(value instanceof Map)) continue;
    const remaining = new Map<string, YamlValue>();
    value.forEach((item, key) => {
      if (!reportedRetroKey(key, retro)) remaining.set(key, item);
    });
    scope.set("retro", remaining);
  }
  for (const { copy } of prefs.scopes)
    if (!plainPreferences(copy, example.get("preferences")))
      deferNow("harness preferences need the full check");
  providers.assets.set("preferences", prefs.copy).delete("harnesses");
  const action = prefs.read.length
    ? `in ${path}, write preferences.models as a map with avoid: [model-id, ...] using the intended IDs, fix any other reported errors, and rerun`
    : "fix the entries above in catalog.yaml or assets.yaml and rerun check";
  const lines =
    errors.length === 0
      ? []
      : [
          ...checkErrors(errors, full),
          approvalAction(errors, path) ?? `error: ${errors.length} problem(s); action: ${action}`,
        ];
  return {
    projected: providers.assets,
    retro,
    errors: lines,
    approvalProviders: approvals.missing,
    approvalWindows: approvalWindowWarning(approvals.windows, full),
  };
}

export function policyWarning(policy: { root: string; source: string } | undefined): string[] {
  if (policy === undefined) return [];
  const command = orchCommand(undefined, ["policy", "--check", "--repo", policy.root]);
  return [
    `warning: Retro.cap_exempt_severity: expected off, critical, or high. fix Retro.cap_exempt_severity in ${policy.source} and run ${command}`,
  ];
}
