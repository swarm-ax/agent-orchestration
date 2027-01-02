// `_check_dispatch` for settings that are the receipt's and need no approval; else Python answers.
import type { ReadJournal } from "../commands/review/read-journal.ts";
import { preference, type YamlMap } from "../core/entry.ts";
import { pythonRegex } from "../parity/regex.ts";
import { type Catalog, loadCatalog, truthy } from "../reviewer-selection/catalog.ts";
import { avoidMatch, modelPolicy } from "../reviewer-selection/policy.ts";
import { skillFile } from "../skill-dir.ts";
import { isPrintable, serviceTiers } from "./pycompat.ts";
import {
  deferNow,
  flagValue,
  isDeferral,
  type readArgs,
  requirePlainAvoid,
  verificationOff,
} from "./result.ts";
import {
  hold,
  passDigest,
  type Binding,
  type CheckedSettings,
  type DispatchSettings,
} from "./settings-hold.ts";
import {
  canonicalPool,
  executedModel,
  fields as DISPATCH_FIELDS,
  isStandardTier,
  normalizeEffort,
  observedFlags,
  optionalValue,
  snapshotResolver,
  standardTiers,
  type DispatchField,
  type Observed,
  type VerifiedSettings,
} from "./settings-normalize.ts";

export { isStandardTier } from "./settings-normalize.ts";
export type { CheckedSettings, DispatchSettings } from "./settings-hold.ts";

const ALIAS = pythonRegex(String.raw`^[A-Za-z0-9._/-]+\Z`);
const RUNG = pythonRegex(
  String.raw`^([A-Za-z0-9._-]+):([^@\s]+)@(none|low|medium|high|xhigh|max|ultra)\Z`,
);
const WHEN_CHOICES: Record<string, readonly string[]> = {
  complexity: ["trivial", "standard", "hard", "frontier"],
  risk: ["low", "medium", "high"],
  role: ["implementer", "reviewer", "orchestrator"],
};

const SECRET_REMINDER = pythonRegex(
  String.raw`\b(?:(?:token|secret|password)\s*[=:]|(?:gh[pousr]_|github_pat_|sk-|AKIA)\w{8,})`,
  "i",
);
const PATH_REMINDER = pythonRegex(String.raw`(?:^|[\s='"(])(?:/|~/|[A-Za-z]:\\)`);

export type FileObservation = {
  run: string | undefined;
  supplied: string | undefined;
  /** Partial, or with a worker that is no ID. */
  relaxed: boolean;
  worker: string | undefined;
  /** Original worker spelling for gate evidence and same-thread recovery. */
  rawWorker?: string | undefined;
  implicitDefaultTier?: boolean;
  catalog: Catalog;
  /** Why Python refuses the observation, once nothing it checks first has answered. */
  problem?: string;
};

/** The assets ask Python to check, and name their avoided models as it reads them. */
export function requirePlainChecks(assets: YamlMap): void {
  if (verificationOff(assets)) deferNow("dispatch verification is not check");
  requirePlainAvoid(assets);
}

/** What `bind` writes for an `off` verdict: the rung as the receipt spells it. */
export function offSettings(rung: unknown, executed: string | undefined): DispatchSettings {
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

const meteredDenied = (chosen: YamlMap | undefined, assets: YamlMap, approved: boolean): boolean =>
  truthy(chosen?.get("pay_per_use")) && !(approved && preference(assets, "pay_per_use") === "ask");

function requireResolvedAvoid(assets: YamlMap, resolve: ReturnType<typeof snapshotResolver>): void {
  const raw = preference(assets, "models.avoid");
  if (
    Array.isArray(raw) &&
    raw.some((e) => typeof e !== "string" || resolve(e, true, true)[0] === undefined)
  )
    deferNow("unresolved avoided model");
}

/** The catalog ID both spellings name, or why policy/approvals send the observation to `hold`. */
function approvedModel(
  [provider, chosen, mid, effort]: readonly [string, YamlMap | undefined, string, string],
  observed: { model: string | null; executed: string | null; requested: string | null },
  assets: YamlMap,
  catalog: Catalog,
  context: Readonly<Record<string, unknown>>,
  harness?: string,
  meteredApproved = false,
): { canonical: string; reportedModel: string | null } | { mismatch: string } {
  const resolveSnapshot = snapshotResolver(catalog);
  const prefixes = observed.model === null || observed.executed !== null;
  const want = resolveSnapshot(mid, prefixes, true)[0];
  const got =
    observed.model === null ? undefined : resolveSnapshot(observed.model, prefixes, true)[0];
  const canonical = want?.get("id");
  if (typeof canonical !== "string") return deferNow("model differs or is not in the catalog");
  if (observed.model !== null && got?.get("id") !== canonical)
    return deferNow("model differs or is not in the catalog");
  requireResolvedAvoid(assets, resolveSnapshot);
  const avoid = avoidMatch(assets, resolveSnapshot);
  const names = [mid, canonical, observed.model, observed.requested, observed.executed].filter(
    (name): name is string => name !== null,
  );
  if (names.some(avoid) || modelPolicy(chosen, mid, want, undefined, () => false) === "avoid")
    return { mismatch: "avoided model" };
  const rawGated = catalog.get("emergency_efforts");
  const gated = Array.isArray(rawGated) ? rawGated : ["max", "ultra"];
  const modelEmergency = want?.get("cost") === "emergency";
  const effortEmergency = gated.includes(effort);
  if (
    (modelEmergency || effortEmergency) &&
    !granted(assets, provider, canonical, effort, modelEmergency, effortEmergency, context, harness)
  )
    return { mismatch: "emergency" };
  if (meteredDenied(chosen, assets, meteredApproved)) return { mismatch: "metered pool" };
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

/** The catalog of the call: the one `--catalog` names, or the skill's. */
export function readDispatchCatalog(
  args: ReturnType<typeof readArgs>,
  cwd: string,
  assetsPath: string,
): Catalog {
  const named = flagValue(args, "--catalog") ?? skillFile("catalog.yaml");
  return loadCatalog(named.startsWith("/") ? named : `${cwd}/${named}`, assetsPath);
}

export function catalogOf(
  file: FileObservation | undefined,
  args: ReturnType<typeof readArgs>,
  cwd: string,
  assetsPath: string,
  journal: ReadJournal,
): Catalog {
  if (file !== undefined) return file.catalog;
  const named = flagValue(args, "--catalog");
  if (named !== undefined) journal.readFile(named.startsWith("/") ? named : `${cwd}/${named}`);
  return readDispatchCatalog(args, cwd, assetsPath);
}

function observedTier(raw: string | null, standard: () => unknown): string | null {
  if (raw === null) return null;
  return isStandardTier(raw.toLowerCase(), standard())
    ? "default"
    : deferNow("a service tier other than default");
}

type SettingsOutcome =
  | { kind: "verified"; settings: VerifiedSettings }
  | { kind: "mismatch"; reason: string };

function evaluateSettings(
  receipt: Readonly<Record<string, unknown>>,
  observed: Observed,
  assets: YamlMap,
  assetsPath: string,
  catalog?: Catalog,
  harness?: string,
  meteredApproved = false,
): SettingsOutcome {
  requirePlainChecks(assets);
  const [, rawProvider = "", mid = "", effort = ""] =
    RUNG.exec(String(receipt.rung)) ?? deferNow("rung");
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
    rawEffort === null ? (ran === executed ? null : effort) : normalizeEffort(rawEffort);
  const obsProvider =
    rawObsProvider === null ? null : canonicalPool(assets, rawObsProvider, harness)[0];
  if (
    (obsProvider !== null && obsProvider !== provider) ||
    (obsEffort !== null && obsEffort !== effort)
  )
    return { kind: "mismatch", reason: "provider or effort differs or needs approval" };
  const rawModel = optionalValue(observed.model);
  const modelCheck = approvedModel(
    [provider, chosen, mid, effort],
    { model: ran ?? rawModel, executed, requested: rawModel },
    assets,
    effective,
    receipt,
    harness,
    meteredApproved,
  );
  if ("mismatch" in modelCheck) return { kind: "mismatch", reason: modelCheck.mismatch };
  const { canonical, reportedModel } = modelCheck;
  const reported: Record<DispatchField, string | null> = {
    provider: obsProvider,
    model: reportedModel,
    effort: obsEffort,
    service_tier: obsTier,
  };
  const missing = DISPATCH_FIELDS.filter((field) => reported[field] === null);
  return {
    kind: "verified",
    settings: {
      provider,
      model: canonical,
      effort,
      executed,
      requested: { provider: rawProvider, model: mid, effort },
      reported,
      missing,
    },
  };
}

export function verified(...args: Parameters<typeof evaluateSettings>): VerifiedSettings {
  const outcome = evaluateSettings(...args);
  if (outcome.kind === "mismatch") deferNow(outcome.reason);
  return outcome.settings;
}

const settingsDefers = new Set([
  "model differs or is not in the catalog",
  "avoided model",
  "emergency",
  "metered pool",
  "a service tier other than default",
  "provider or effort differs or needs approval",
  "observed settings need Python: pool policy",
]);

export const settingsDeferral = (error: unknown): error is Error =>
  isDeferral(error) && settingsDefers.has(error.message);

export function checkedSettings(
  args: ReturnType<typeof readArgs>,
  receipt: Readonly<Record<string, unknown>>,
  scope: {
    assets: YamlMap;
    catalog: Catalog;
    aliasHarness: string | undefined;
    assetsPath: string;
  },
  binding?: Binding,
  file?: FileObservation,
): CheckedSettings {
  const { assets, assetsPath, catalog, aliasHarness } = scope;
  if (file?.implicitDefaultTier === true && receipt.service_tier !== "default")
    args.flags.delete("--service-tier");
  const holdFor = (reason: string): CheckedSettings => {
    const [, provider = "", model = "", effort = ""] = RUNG.exec(String(receipt.rung)) ?? [];
    const tier = receipt.service_tier;
    if (
      args.flags.has("--final-review") ||
      (args.flags.has("--observed") && !args.flags.has("--resumed")) ||
      typeof tier !== "string" ||
      !serviceTiers.includes(tier)
    )
      deferNow(reason);
    return {
      settings: hold(
        args,
        { provider, model, effort, service_tier: tier },
        scope,
        binding,
        assetsPath,
        receipt.candidates,
        file?.rawWorker,
      ),
      fingerprint: undefined,
    };
  };
  try {
    const outcome = evaluateSettings(
      receipt,
      observedFlags(args),
      assets,
      assetsPath,
      catalog,
      aliasHarness,
      args.flags.has("--pay-per-use-approved"),
    );
    if (outcome.kind === "mismatch") return holdFor(outcome.reason);
    const { settings } = outcome;
    if (settings.missing.length > 0) return { settings: { ...settings }, fingerprint: undefined };
    const { provider, model, effort } = settings.requested;
    return {
      settings: { ...settings },
      fingerprint: () =>
        passDigest(
          args,
          settings.reported,
          scope,
          { provider, model, effort, service_tier: "default" },
          binding,
        ),
    };
  } catch (error) {
    if (!settingsDeferral(error)) throw error;
    return holdFor(error.message);
  }
}
