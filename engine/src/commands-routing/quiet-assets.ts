// The assets values Python refuses, or reads more state for, before an argument refusal.
import { statSync } from "node:fs";
import { dirname, join } from "node:path";

import {
  selectApprovalPreferenceRules,
  selectApprovalProviderRules,
} from "../commands/ops/check-data.ts";
import { isAbsent } from "../commands/shared/sandbox.ts";
import { preference } from "../core/assets.ts";
import { strip, type YamlMap, type YamlValue } from "../core/yaml.ts";
import { pythonRegex } from "../parity/regex.ts";
import * as models from "../reviewer-selection/entry.ts";
import { skillFile } from "../skill-dir.ts";
import { deferNow } from "./types.ts";

const printable = pythonRegex(String.raw`^[ -~]*[!-~][ -~]*\Z`);
const POLICIES = ["ending", "spend-first", "normal", "preserve", "avoid"];
const STATUSES = ["ok", "low", "exhausted"];
const EFFORTS = ["none", "low", "medium", "high", "xhigh", "max", "ultra"];

function among(map: YamlMap, key: string, choices: readonly string[]): boolean {
  const value = map.get(key);
  return !map.has(key) || (typeof value === "string" && choices.includes(value));
}

const validEfforts = (value: YamlValue | undefined): boolean =>
  Array.isArray(value) &&
  value.length > 0 &&
  new Set(value).size === value.length &&
  value.every((effort) => typeof effort === "string" && EFFORTS.includes(effort));

const efforts = (value: YamlValue | undefined): boolean =>
  value === undefined || validEfforts(value);

const modelEfforts = (value: YamlValue | undefined): boolean =>
  value === undefined ||
  (value instanceof Map &&
    [...value].every(([mid, list]) => strip(mid) !== "" && validEfforts(list)));

const approvalProviderRules = new Map(selectApprovalProviderRules());
const approvalPreferenceRules = new Map(selectApprovalPreferenceRules());

/** A pool `_read_assets(validate=True)` has nothing to say about, and select nothing extra to read. */
function requireQuietPool(pool: YamlValue, approvals: boolean): void {
  if (!(pool instanceof Map)) return deferNow("a provider is not a mapping");
  // A cap reads the ledger's reservations and a manual reset runs a second selection.
  if (["max_concurrent", "manual_reset", "tpm_limit"].some((key) => pool.has(key)))
    deferNow("a provider cap or manual reset needs Python");
  const probe = pool.get("probe");
  const groups = pool.get("groups") ?? [];
  const tierRule = approvals ? approvalProviderRules.get("service_tier") : undefined;
  const serviceTierOk =
    tierRule === undefined
      ? among(pool, "service_tier", ["default"])
      : !pool.has("service_tier") || tierRule(pool.get("service_tier") ?? null);
  const quiet =
    among(pool, "policy", POLICIES) &&
    among(pool, "status", STATUSES) &&
    serviceTierOk &&
    efforts(pool.get("efforts")) &&
    modelEfforts(pool.get("model_efforts")) &&
    !(probe instanceof Map && probe.has("home")) &&
    Array.isArray(groups) &&
    groups.every(
      (group) =>
        group instanceof Map &&
        among(group, "policy", POLICIES) &&
        among(group, "status", STATUSES),
    );
  if (!quiet) deferNow("a provider needs the full check");
}

/** The preferences Python refuses or adds a note for while it ranks. */
export function requireQuietAssets(assets: YamlMap, path: string, approvals = false): void {
  // A local catalog Python would refuse is read before any argument.
  const local = join(dirname(path), "catalog.local.yaml");
  if (!isAbsent(local) && !statSync(local).isFile()) deferNow("the local catalog is not a file");
  models.loadCatalog(skillFile("catalog.yaml"), path);
  const pools = assets.get("providers") ?? [];
  if (Array.isArray(pools)) for (const pool of pools) requireQuietPool(pool, approvals);
  const avoid = preference(assets, "models.avoid") ?? [];
  const floors = preference(assets, "tier_floors") ?? new Map<string, YamlValue>();
  const declared = preference(assets, "models");
  const shaped =
    (declared === undefined || declared === null || declared instanceof Map) &&
    Array.isArray(avoid) &&
    avoid.every((entry) => typeof entry === "string" && printable.test(entry)) &&
    floors instanceof Map &&
    [...floors.values()].every((floor) => typeof floor === "number");
  const approvalOk = [...approvalPreferenceRules].every(([key, rule]) => {
    const value = preference(assets, key);
    return value === undefined || (approvals && rule(value));
  });
  if (!shaped || !approvalOk) deferNow("preferences need Python");
}
