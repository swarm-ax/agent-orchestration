// `_check_dispatch` for settings that are the receipt's and need no approval; else Python answers.
import { preference, type YamlMap } from "../core/entry.ts";
import { providerQuirk, UNPROVEN } from "../host/quirks.ts";
import { pythonRegex } from "../parity/regex.ts";
import { type Catalog, loadCatalog } from "../reviewer-selection/catalog.ts";
import { avoidMatch, modelPolicy } from "../reviewer-selection/policy.ts";
import { resolver } from "../reviewer-selection/resolve.ts";
import { modelSnapshotBase } from "../reviewer-selection/text.ts";
import { skillFile } from "../skill-dir.ts";
import { isAscii, isPrintable, pyStrip } from "./pycompat.ts";
import { deferNow, flagValue, type readArgs, requirePlainAvoid } from "./result.ts";

const RUNG = pythonRegex(
  String.raw`^([A-Za-z0-9._-]+):([^@\s]+)@(none|low|medium|high|xhigh|max|ultra)\Z`,
);
const WHEN_CHOICES: Record<string, readonly string[]> = {
  complexity: ["trivial", "standard", "hard", "frontier"],
  risk: ["low", "medium", "high"],
  role: ["implementer", "reviewer", "orchestrator"],
};

const DISPATCH_FIELDS = ["provider", "model", "effort", "service_tier"] as const;
type DispatchField = (typeof DISPATCH_FIELDS)[number];
const SECRET_REMINDER = pythonRegex(
  String.raw`\b(?:(?:token|secret|password)\s*[=:]|(?:gh[pousr]_|github_pat_|sk-|AKIA)\w{8,})`,
  "i",
);
const PATH_REMINDER = pythonRegex(String.raw`(?:^|[\s='"(])(?:/|~/|[A-Za-z]:\\)`);

export type Observed = Record<
  "provider" | "model" | "effort" | "tier" | "executed",
  string | undefined
>;

export function observedFlags(args: ReturnType<typeof readArgs>): Observed {
  return {
    provider: flagValue(args, "--provider"),
    model: flagValue(args, "--model"),
    effort: flagValue(args, "--effort"),
    tier: flagValue(args, "--service-tier"),
    executed: flagValue(args, "--executed-model"),
  };
}

export type FileObservation = {
  run: string | undefined;
  supplied: string | undefined;
  relaxed: boolean;
  worker: string | undefined;
  catalog: Catalog;
  /** Why Python refuses the observation, once nothing it checks first has answered. */
  problem?: string;
};

export type VerifiedSettings = {
  provider: string;
  model: string;
  effort: string;
  executed: string | null;
  requested: { provider: string; model: string; effort: string };
  reported: Record<DispatchField, string | null>;
  missing: DispatchField[];
  /** Verification is off: nothing was compared, so nothing is recorded as verified. */
  off?: boolean;
};

function optionalValue(raw: string | undefined): string | null {
  if (raw === undefined) return null;
  const text = pyStrip(raw);
  if (["", "unknown", "unverified"].includes(text.toLowerCase())) return null;
  if (!isAscii(text)) deferNow("observed value");
  return isPrintable(raw) ? text : null;
}

function pool(assets: YamlMap, id: string): YamlMap | undefined {
  const providers = assets.get("providers");
  const lower = id.toLowerCase();
  return (Array.isArray(providers) ? providers : []).find((entry): entry is YamlMap => {
    if (!(entry instanceof Map)) return false;
    const raw = entry.get("id");
    return typeof raw === "string" && raw.toLowerCase() === lower;
  });
}

const ALIAS = pythonRegex(String.raw`^[A-Za-z0-9._/-]+\Z`);
const HARNESS = pythonRegex(String.raw`^[A-Za-z0-9][A-Za-z0-9._-]*\Z`);

/** Resolve only configurations whose aliases have one owner across all scopes. */
function providerAliases(assets: YamlMap, harness?: string): Map<string, string> {
  const aliases = new Map<string, string>();
  const owners = new Map<string, string>();
  const providers = assets.get("providers");
  const ids = new Set<string>();
  for (const entry of Array.isArray(providers) ? providers : []) {
    const id = entry instanceof Map ? entry.get("id") : undefined;
    if (typeof id !== "string" || !ALIAS.test(id) || ids.has(id.toLowerCase()))
      return deferNow("provider aliases");
    ids.add(id.toLowerCase());
  }
  for (const entry of Array.isArray(providers) ? providers : []) {
    if (entry instanceof Map && entry.has("aliases"))
      addProviderAliases(entry, harness, ids, owners, aliases);
  }
  return aliases;
}

function addProviderAliases(
  entry: YamlMap,
  harness: string | undefined,
  ids: Set<string>,
  owners: Map<string, string>,
  aliases: Map<string, string>,
): void {
  const id = entry.get("id") as string;
  const raw: unknown = entry.get("aliases");
  const scopes: [string | undefined, unknown][] =
    raw instanceof Map ? Array.from((raw as YamlMap).entries()) : [[undefined, raw]];
  for (const [scope, value] of scopes) {
    if (scope !== undefined && (typeof scope !== "string" || !HARNESS.test(scope)))
      deferNow("provider aliases");
    const list = scope !== undefined && typeof value === "string" ? [value] : value;
    if (!Array.isArray(list)) deferNow("provider aliases");
    for (const alias of list) {
      if (typeof alias !== "string" || !ALIAS.test(alias)) deferNow("provider aliases");
      const key = alias.toLowerCase();
      if (owners.has(key) || ids.has(key)) deferNow("provider aliases");
      owners.set(key, id);
      aliases.set(key, scope === undefined || scope === harness || harness === undefined ? id : "");
    }
  }
}

/** Canonical provider ID for the selected harness, without harness overlays. */
export function canonicalPool(
  assets: YamlMap,
  id: string,
  harness?: string,
): [string, YamlMap | undefined] {
  const named = providerAliases(assets, harness).get(id.toLowerCase()) ?? id;
  if (named === "") return deferNow("provider aliases");
  const found = pool(assets, named);
  return [found === undefined ? named : (found.get("id") as string), found];
}

/** The assets ask Python to check, and name their avoided models as it reads them. */
export function requirePlainChecks(assets: YamlMap): void {
  if ((preference(assets, "dispatch.verify") ?? "check") !== "check")
    deferNow("dispatch verification is not check");
  requirePlainAvoid(assets);
}

/** What `bind` writes for an `off` verdict: the rung as the receipt spells it. */
export function offSettings(rung: unknown, executed: string | undefined): VerifiedSettings {
  const [, provider = "", model = "", effort = ""] = RUNG.exec(String(rung)) ?? deferNow("rung");
  return {
    off: true,
    provider,
    model,
    effort,
    executed: executed === undefined ? null : optionalValue(executed),
    requested: { provider, model, effort },
    reported: { provider: null, model: null, effort: null, service_tier: null },
    missing: [],
  };
}

function validWhen(when: YamlMap, context: Readonly<Record<string, unknown>>): boolean {
  for (const [key, allowed] of Array.from(when)) {
    const choices = WHEN_CHOICES[key];
    if (choices === undefined || !Array.isArray(allowed) || allowed.length === 0) return false;
    if (allowed.some((item) => typeof item !== "string" || !choices.includes(item))) return false;
    const own = context[key];
    if (typeof own !== "string" || !allowed.includes(own)) return false;
  }
  return true;
}

/** An `approved_emergency` grant of the model itself, for good, whose `when` the receipt meets. */
function granted(
  assets: YamlMap,
  provider: string,
  id: string,
  effort: string,
  modelEmergency: boolean,
  effortEmergency: boolean,
  context: Readonly<Record<string, unknown>>,
  harness?: string,
): boolean {
  const matchesTarget = (target: unknown): boolean => {
    if (typeof target !== "string") return false;
    if (target === id) return true;
    if (target.endsWith(":*")) {
      const prefix = target.slice(0, -2);
      return ALIAS.test(prefix) && canonicalPool(assets, prefix, harness)[0] === provider;
    }
    return !modelEmergency && effortEmergency && target === `${id}@${effort}`;
  };
  const entries = preference(assets, "approved_emergency");
  return (Array.isArray(entries) ? entries : []).some((entry) => {
    if (!(entry instanceof Map)) return matchesTarget(entry);
    if (!matchesTarget(entry.get("target"))) return false;
    if (entry.size === 1) return true;
    const when = entry.get("when");
    return entry.size === 2 && when instanceof Map && validWhen(when, context);
  });
}

/** The catalog ID both spellings name, when nothing asks for an approval or avoids the model. */
function approvedModel(
  [provider, chosen, mid, effort]: readonly [string, YamlMap | undefined, string, string],
  observed: { model: string | null; executed: string | null; requested: string | null },
  assets: YamlMap,
  catalog: Catalog,
  context: Readonly<Record<string, unknown>>,
  harness?: string,
): { canonical: string; reportedModel: string | null } {
  const resolve = resolver(catalog);
  const resolveSnapshot: typeof resolve = (name, allowPrefixes, allowFuzzy) => {
    const [model, ambiguous] = resolve(name, allowPrefixes, allowFuzzy);
    if (model !== undefined || ambiguous) return [model, ambiguous];
    const base = modelSnapshotBase(name);
    return base === name ? [undefined, false] : resolve(base, allowPrefixes, allowFuzzy);
  };
  const prefixes = observed.model === null || observed.executed !== null;
  const want = resolveSnapshot(mid, prefixes, true)[0];
  const got =
    observed.model === null ? undefined : resolveSnapshot(observed.model, prefixes, true)[0];
  const canonical = want?.get("id");
  if (typeof canonical !== "string") return deferNow("model differs or is not in the catalog");
  if (observed.model !== null && got?.get("id") !== canonical)
    return deferNow("model differs or is not in the catalog");
  const avoid = avoidMatch(assets, resolveSnapshot);
  const names = [mid, canonical, observed.model, observed.requested, observed.executed].filter(
    (name): name is string => name !== null,
  );
  if (names.some(avoid) || modelPolicy(chosen, mid, want, undefined, () => false) === "avoid")
    deferNow("avoided model");
  const rawGated = catalog.get("emergency_efforts");
  const gated = Array.isArray(rawGated) ? rawGated : ["max", "ultra"];
  const modelEmergency = want?.get("cost") === "emergency";
  const effortEmergency = gated.includes(effort);
  if (
    (modelEmergency || effortEmergency) &&
    !granted(assets, provider, canonical, effort, modelEmergency, effortEmergency, context, harness)
  )
    deferNow("emergency");
  if (
    chosen !== undefined &&
    ![undefined, null, false].includes(chosen.get("pay_per_use") as boolean | null | undefined)
  )
    deferNow("metered pool");
  return { canonical, reportedModel: observed.model === null ? null : canonical };
}

/** `_dispatch_observation_advisory` filtered through `_valid_reminder`. */
export function observationAdvisory(
  settings: VerifiedSettings,
  run: string,
  worker?: string,
): string {
  const entries: [string, string][] = DISPATCH_FIELDS.map((field) => [
    field,
    settings.reported[field] ?? `<observed ${field}>`,
  ]);
  if (run !== "") entries.push(["childRunId", run]);
  if (worker !== undefined) entries.push(["childThreadId", worker]);
  if (settings.executed !== null) entries.push(["executed_model", settings.executed]);
  const placeholders = settings.missing.map((field) => `<observed ${field}>`);
  const payload = `{${entries.map(([k, v]) => `${JSON.stringify(k)}: ${JSON.stringify(v)}`).join(", ")}}`;
  const line =
    `replace ${placeholders.join(", ")} with the actual ` +
    `value${placeholders.length > 1 ? "s" : ""} and rerun with --observed - using this JSON: ${payload}`;
  const valid =
    isPrintable(line) &&
    !line.includes("action:") &&
    !line.includes("Traceback (most recent call last)") &&
    !SECRET_REMINDER.test(line) &&
    !PATH_REMINDER.test(line);
  return `advisory: ${valid ? line : "reminder unavailable; retry on the next run"}`;
}

/** The settings Python records when supplied observations match the receipt's rung and tier. */
/** The catalog of the call: the one `--catalog` names, or the skill's. */
export function readDispatchCatalog(
  args: ReturnType<typeof readArgs>,
  cwd: string,
  assetsPath: string,
): Catalog {
  const named = flagValue(args, "--catalog") ?? skillFile("catalog.yaml");
  return loadCatalog(named.startsWith("/") ? named : `${cwd}/${named}`, assetsPath);
}

export const catalogOf = (
  file: FileObservation | undefined,
  args: ReturnType<typeof readArgs>,
  cwd: string,
  assetsPath: string,
): Catalog => file?.catalog ?? readDispatchCatalog(args, cwd, assetsPath);

/** A tier whose equality under Python's casefold is proven. */
export function isStandardTier(tier: string, configured: unknown): boolean {
  const standard = Array.isArray(configured) ? configured : ["default", "standard", "auto"];
  return standard.some(
    (name: unknown) => typeof name === "string" && isAscii(name) && name.toLowerCase() === tier,
  );
}

/** The tiers a pool counts as standard, under the name Python reads them by. */
function standardTiers(
  catalog: Catalog,
  config: YamlMap | undefined,
  provider: string,
  canonical: string,
): unknown {
  const tiers = providerQuirk(catalog, config, provider, canonical, "standard_service_tiers");
  return tiers === UNPROVEN ? deferNow("observed settings need Python: pool policy") : tiers;
}

function observedTier(raw: string | null, standard: () => unknown): string | null {
  if (raw === null) return null;
  return isStandardTier(raw.toLowerCase(), standard())
    ? "default"
    : deferNow("a service tier other than default");
}

/**
 * A harness may name the executed model `<id>-<effort>`. Only the receipt's effort passes here; any
 * other suffix stays unresolved, so Python reports it.
 */
function executedModel(executed: string | null, effort: string, catalog: Catalog): string | null {
  if (executed === null || !executed.endsWith(`-${effort}`)) return executed;
  const resolve = resolver(catalog);
  const id = executed.slice(0, -effort.length - 1);
  const exact = resolve(executed, true, true)[0] === undefined;
  return exact && resolve(id, true, true)[0]?.get("id") === id ? id : executed;
}

export function verified(
  receipt: Readonly<Record<string, unknown>>,
  observed: Observed,
  assets: YamlMap,
  assetsPath: string,
  catalog?: Catalog,
  harness?: string,
): VerifiedSettings {
  requirePlainChecks(assets);
  const rung = RUNG.exec(String(receipt.rung)) ?? deferNow("rung");
  const [, rawProvider = "", mid = "", effort = ""] = rung;
  const [provider, chosen] = canonicalPool(assets, rawProvider, harness);
  const executed = observed.executed === undefined ? null : optionalValue(observed.executed);
  if (receipt.service_tier !== "default") deferNow("a service tier other than default");
  const effective = catalog ?? loadCatalog(skillFile("catalog.yaml"), assetsPath);
  if (!isStandardTier("default", standardTiers(effective, chosen, provider, provider)))
    deferNow("observed settings need Python: pool policy");
  const rawObsProvider = optionalValue(observed.provider);
  const obsTier = observedTier(optionalValue(observed.tier), () =>
    standardTiers(effective, chosen, rawObsProvider ?? rawProvider, provider),
  );
  const ran = executedModel(executed, effort, effective);
  const rawEffort = optionalValue(observed.effort);
  const obsEffort =
    rawEffort === null ? (ran === executed ? null : effort) : rawEffort.toLowerCase();
  const obsProvider =
    rawObsProvider === null ? null : canonicalPool(assets, rawObsProvider, harness)[0];
  if (
    (obsProvider !== null && obsProvider !== provider) ||
    (obsEffort !== null && obsEffort !== effort)
  )
    deferNow("provider or effort differs or needs approval");
  const rawModel = optionalValue(observed.model);
  const spoken = { model: ran ?? rawModel, executed, requested: rawModel };
  const { canonical, reportedModel } = approvedModel(
    [provider, chosen, mid, effort],
    spoken,
    assets,
    effective,
    receipt,
    harness,
  );
  const reported: Record<DispatchField, string | null> = {
    provider: obsProvider,
    model: reportedModel,
    effort: obsEffort,
    service_tier: obsTier,
  };
  const missing = DISPATCH_FIELDS.filter((field) => reported[field] === null);
  const requested = { provider: rawProvider, model: mid, effort };
  return { provider, model: canonical, effort, executed, requested, reported, missing };
}
