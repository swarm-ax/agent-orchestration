// The mismatch result of _check_dispatch and the inputs Python records for its gate.
import { preference } from "../core/entry.ts";
import { pythonRegex } from "../parity/regex.ts";
import { type Catalog, truthy } from "../reviewer-selection/catalog.ts";
import { modelPolicy } from "../reviewer-selection/policy.ts";
import { norm } from "../reviewer-selection/text.ts";
import { isAscii, pyRepr, serviceTiers } from "./pycompat.ts";
import { deferNow, flagValue, type readArgs } from "./result.ts";
import { grants, holdDigest, type Binding } from "./settings-fingerprint.ts";
import {
  canonicalPool,
  isStandardTier,
  observedFlags,
  optionalValue,
  snapshotResolver,
  standardTiers,
  efforts,
  fields,
  type VerifiedSettings,
} from "./settings-normalize.ts";
import { recoveryFor, type Selection, type SettingsScope as Scope } from "./settings-recovery.ts";

const poolId = pythonRegex(String.raw`^[A-Za-z0-9._/-]+\Z`);
type Args = ReturnType<typeof readArgs>;
export type { Binding } from "./settings-fingerprint.ts";
type SettingsHold = {
  mismatches: string[];
  reason: string;
  digest: string;
  decision: string;
};
export type DispatchSettings = VerifiedSettings & { hold?: SettingsHold };
export type CheckedSettings = {
  settings: DispatchSettings;
  fingerprint: (() => string) | undefined;
};

function isFast(scope: Scope, provider: string, tier: string): boolean {
  const [id, pool] = canonicalPool(scope.assets, provider, scope.aliasHarness);
  const standard = standardTiers(scope.catalog, pool, provider, id);
  if (
    Array.isArray(standard) &&
    standard.some((name) => typeof name === "string" && !isAscii(name))
  )
    deferNow("dispatch tier names need Python");
  return !isStandardTier(tier, standard);
}

function emergencyEffort(catalog: Catalog, effort: string): boolean {
  const value = catalog.get("emergency_efforts");
  if (value === undefined) return effort === "max" || effort === "ultra";
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string"))
    deferNow("catalog emergency efforts need Python");
  return value.includes(effort);
}

function spend(
  scope: Scope,
  selection: Selection,
  meteredApproved: boolean,
  resolve: ReturnType<typeof snapshotResolver>,
): string[] {
  const { assets, catalog, aliasHarness } = scope;
  const { provider, model, effort, service_tier: tier } = selection;
  const [, pool] = canonicalPool(assets, provider, aliasHarness);
  const route = resolve(model, true, true)[0];
  const offer =
    pool !== undefined || resolve(model, false, true)[0] !== undefined ? route : undefined;
  const result: string[] = [];
  if (modelPolicy(pool, model, offer, undefined, () => false) === "avoid")
    result.push("provider_policy");
  if (truthy(pool?.get("pay_per_use")) && !meteredApproved) result.push("pay_per_use");

  const gated = emergencyEffort(catalog, effort);
  const emergency = offer?.get("cost") === "emergency";
  if (emergency || gated) {
    const id = offer?.get("id");
    const approved = grants(preference(assets, "approved_emergency")).some((target) => {
      if (typeof id !== "string") return false;
      if (target.endsWith(":*")) {
        const name = target.slice(0, -2);
        return poolId.test(name) && canonicalPool(assets, name, aliasHarness)[0] === provider;
      }
      return target === id || (!emergency && target === `${id}@${effort}`);
    });
    if (!approved) result.push("approved_emergency");
  }
  if (isFast(scope, provider, tier)) {
    const standing = grants(preference(assets, "approved_fast"));
    const approved =
      tier === "fast" &&
      (pool?.get("service_tier") === "fast" ||
        standing.some(
          (target) =>
            poolId.test(target) && canonicalPool(assets, target, aliasHarness)[0] === provider,
        ));
    if (!approved) result.push("approved_fast");
  }
  return result;
}

function reportedModel(
  rawModel: string | null,
  rawEffort: string | null,
  executed: string | null,
  expectedEffort: string,
  resolve: ReturnType<typeof snapshotResolver>,
) {
  let effort = rawEffort === null ? null : rawEffort.toLowerCase();
  if (rawEffort !== null && ["extra-high", "x-high"].includes(norm(rawEffort))) effort = "xhigh";
  let model = executed ?? rawModel;
  const suffix = executed?.split("-").at(-1) ?? "";
  if (executed !== null && suffix.length < executed.length) {
    const base = executed.slice(0, -suffix.length - 1);
    if (
      efforts.includes(suffix) &&
      resolve(executed, true, true)[0] === undefined &&
      resolve(base, true, true)[0]?.get("id") === base
    ) {
      model = base;
      if (effort === null || effort === expectedEffort) effort = suffix;
    }
  }
  return { model, effort };
}

function compare(
  args: Args,
  expected: Selection,
  scope: Scope,
  resolve: ReturnType<typeof snapshotResolver>,
) {
  const observed = observedFlags(args);
  const executed = optionalValue(observed.executed);
  const rawModel = optionalValue(observed.model);
  const rawProvider = optionalValue(observed.provider);
  const tier = optionalValue(observed.tier)?.toLowerCase() ?? null;
  const rawEffort = optionalValue(observed.effort);
  const { model, effort } = reportedModel(rawModel, rawEffort, executed, expected.effort, resolve);
  const canonical = (raw: string) => {
    const id = resolve(raw, executed !== null, true)[0]?.get("id");
    return typeof id === "string" ? id : raw;
  };
  const avoidNames = [expected.model, rawModel, executed];
  const provider =
    rawProvider === null ? null : canonicalPool(scope.assets, rawProvider, scope.aliasHarness)[0];
  const normalizedTier = tier === "priority" ? "fast" : tier;
  const service_tier =
    tier !== null && !isFast(scope, rawProvider ?? expected.provider, tier)
      ? "default"
      : normalizedTier;
  const target = { ...expected };
  expected.provider = canonicalPool(scope.assets, expected.provider, scope.aliasHarness)[0];
  if (provider === expected.provider && rawProvider !== null) target.provider = rawProvider;
  if (model !== null) expected.model = canonical(expected.model);
  return {
    reported: { provider, model: model === null ? null : canonical(model), effort, service_tier },
    executed,
    avoidNames,
    target,
  };
}

function avoided(
  scope: Scope,
  resolve: ReturnType<typeof snapshotResolver>,
  names: (string | null)[],
) {
  const raw = preference(scope.assets, "models.avoid");
  const entries = Array.isArray(raw) ? raw : [];
  const matched = new Set<string>();
  for (const name of names) {
    if (name === null) continue;
    for (const entry of entries) {
      if (typeof entry !== "string" || !isAscii(entry)) deferNow("models.avoid needs Python");
      // Unresolved patterns use Python's ordered pending-key expansion.
      const target = resolve(entry, true, true)[0];
      if (target === undefined) deferNow("unresolved avoided model");
      if (resolve(name, true, true)[0]?.get("id") === target.get("id")) matched.add(entry);
    }
  }
  return [...matched];
}

function reasonsFor(
  scope: Scope,
  expected: Selection,
  effective: Selection,
  allowed: boolean,
  resolve: ReturnType<typeof snapshotResolver>,
  hasAvoid: boolean,
) {
  const { assets, aliasHarness } = scope;
  const mismatches: string[] = fields.filter((key) => effective[key] !== expected[key]);
  const actualTier = serviceTiers.indexOf(effective.service_tier);
  if (actualTier >= 0 && actualTier < serviceTiers.indexOf(expected.service_tier))
    mismatches.splice(mismatches.indexOf("service_tier"), 1);
  const denied = spend(scope, expected, allowed, resolve);
  if (expected.service_tier !== "default" && !denied.includes("approved_fast")) {
    const [, pool] = canonicalPool(assets, expected.provider, aliasHarness);
    const policy = pool?.get("service_tier");
    if (policy === "fast" || policy === "fast-when-approved")
      deferNow("dispatch tier policy needs Python");
    denied.push("service_tier_policy");
  }
  if (mismatches.length > 0)
    mismatches.push(
      ...spend(scope, effective, false, resolve).filter((reason) => !denied.includes(reason)),
    );
  if (hasAvoid) denied.push("model_policy");
  mismatches.push(...denied);
  return { mismatches, denied };
}

export function hold(
  args: Args,
  expected: Selection,
  scope: Scope,
  binding: Binding | undefined,
  assetsPath: string,
  candidates: unknown,
  observedWorker: string | undefined,
): DispatchSettings {
  const { assets, catalog } = scope;
  const resolve = snapshotResolver(catalog);
  const observation = compare(args, expected, scope, resolve);
  const { reported, executed, avoidNames } = observation;
  const effective: Selection = {
    provider: reported.provider ?? expected.provider,
    model: reported.model ?? expected.model,
    effort: reported.effort ?? expected.effort,
    service_tier: reported.service_tier ?? expected.service_tier,
  };
  const missing = fields.filter((key) => reported[key] === null);
  const metered = args.flags.has("--pay-per-use-approved");
  const pay = preference(assets, "pay_per_use") ?? null;
  const avoid = avoided(scope, resolve, avoidNames);
  const { mismatches, denied } = reasonsFor(
    scope,
    expected,
    effective,
    metered && pay === "ask",
    resolve,
    avoid.length > 0,
  );
  if (mismatches.length === 0) deferNow("dispatch settings need Python");
  const path = flagValue(args, "--assets") ?? assetsPath;
  const edit = avoidEdit(avoid, path);
  const { decision, effortChange } = recoveryFor(scope, expected, {
    target: observation.target,
    observedEffort: effective.effort,
    observedWorker,
    path,
    candidates,
    mismatches,
    resumed: args.flags.has("--resumed"),
    denied: denied.length > 0,
  });
  const digest = holdDigest(scope, expected, observation, metered, binding, edit, effortChange);
  const reason =
    edit !== undefined
      ? "model-policy"
      : mismatches.some((key) =>
            ["approved_fast", "approved_emergency", "pay_per_use"].includes(key),
          )
        ? "spend-approval"
        : "settings-mismatch";
  return {
    ...expected,
    executed,
    requested: { provider: expected.provider, model: expected.model, effort: expected.effort },
    reported,
    missing,
    hold: {
      mismatches,
      reason,
      digest,
      decision: decision + (edit === undefined ? "" : "; " + edit),
    },
  };
}

function avoidEdit(avoid: string[], path: string): string | undefined {
  if (avoid.length === 0) return undefined;
  return `if the owner lifts the restriction, remove ${avoid.map(pyRepr).join(", ")} from preferences.models.avoid in ${path}; rerun select`;
}

/** The fingerprint of a verified observation is only needed when a matching gate is held. */
export function passDigest(
  args: Args,
  verified: VerifiedSettings["reported"],
  scope: Scope,
  expected: Selection,
  binding: Binding | undefined,
): string {
  const reported = compare(args, expected, scope, snapshotResolver(scope.catalog));
  if (fields.some((field) => reported.reported[field] !== verified[field]))
    deferNow("dispatch resolution settings need Python");
  return holdDigest(
    scope,
    expected,
    reported,
    args.flags.has("--pay-per-use-approved"),
    binding,
    undefined,
  );
}
