// The mismatch result of _check_dispatch and the inputs Python records for its gate.
import type { PyJson, PyObject } from "../commands/landing/forge/py-json.ts";
import { gateDigest } from "../commands/ledger/gate-rows.ts";
import { preference, type YamlMap } from "../core/entry.ts";
import { pythonRegex } from "../parity/regex.ts";
import { type Catalog, truthy } from "../reviewer-selection/catalog.ts";
import { modelPolicy } from "../reviewer-selection/policy.ts";
import { norm } from "../reviewer-selection/text.ts";
import { isAscii, pyRepr, serviceTiers } from "./pycompat.ts";
import { deferNow, flagValue, type readArgs } from "./result.ts";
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

const poolId = pythonRegex(String.raw`^[A-Za-z0-9._/-]+\Z`);
type Selection = Record<(typeof fields)[number], string>;
type Scope = { assets: YamlMap; catalog: Catalog; aliasHarness: string | undefined };
type Args = ReturnType<typeof readArgs>;
type Binding = { run: string; worker: string | undefined };

type SettingsHold = {
  mismatches: string[];
  reason: string;
  digest: string;
  decision: string;
};
export type DispatchSettings = VerifiedSettings & { hold?: SettingsHold };

function grants(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || !raw.every((item) => typeof item === "string" && isAscii(item)))
    deferNow("dispatch approval needs Python");
  return raw as string[];
}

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
  expected.provider = canonicalPool(scope.assets, expected.provider, scope.aliasHarness)[0];
  if (model !== null) expected.model = canonical(expected.model);
  return {
    reported: { provider, model: model === null ? null : canonical(model), effort, service_tier },
    executed,
    avoidNames,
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
): string[] {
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
  mismatches.push(...denied);
  if (hasAvoid) mismatches.push("model_policy");
  return mismatches;
}

export function hold(
  args: Args,
  expected: Selection,
  scope: Scope,
  binding: Binding | undefined,
  assetsPath: string,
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
  const mismatches = reasonsFor(
    scope,
    expected,
    effective,
    metered && pay === "ask",
    resolve,
    avoid.length > 0,
  );
  if (mismatches.length === 0) deferNow("dispatch settings need Python");
  const effort = efforts.indexOf(effective.effort);
  const effortEdit = effort >= 0 && effort < efforts.indexOf(expected.effort);
  if (effortEdit && mismatches.length === 1 && mismatches[0] === "effort")
    deferNow("dispatch effort edit needs Python");

  const edit = avoidEdit(avoid, flagValue(args, "--assets") ?? assetsPath);
  const digest = holdDigest(scope, expected, observation, metered, binding, edit);
  const reason =
    edit !== undefined
      ? "model-policy"
      : mismatches.some((key) =>
            ["approved_fast", "approved_emergency", "pay_per_use"].includes(key),
          )
        ? "spend-approval"
        : "settings-mismatch";
  const decision =
    "stop the worker using the harness cancellation control; confirm it stopped, then rerun select and redispatch" +
    (edit === undefined ? "" : "; " + edit);
  return {
    ...expected,
    executed,
    requested: { provider: expected.provider, model: expected.model, effort: expected.effort },
    reported,
    missing,
    hold: { mismatches, reason, digest, decision },
  };
}

function avoidEdit(avoid: string[], path: string): string | undefined {
  if (avoid.length === 0) return undefined;
  return `if the owner lifts the restriction, remove ${avoid.map(pyRepr).join(", ")} from preferences.models.avoid in ${path}; rerun select`;
}

function holdDigest(
  { assets, aliasHarness }: Scope,
  expected: Selection,
  { reported, executed }: ReturnType<typeof compare>,
  metered: boolean,
  binding: Binding | undefined,
  edit: string | undefined,
): string {
  const pay = preference(assets, "pay_per_use") ?? null;
  const approved = (key: "approved_fast" | "approved_emergency"): PyJson => {
    const raw = preference(assets, key) ?? null;
    return raw === null ? null : grants(raw).map((target): PyJson => target);
  };
  const meteredPolicy =
    typeof pay === "string"
      ? pay
      : pay === null
        ? null
        : deferNow("dispatch metered preference needs Python");
  const inputs = new Map<string, PyJson>([
    ["expected", selectionMap(expected)],
    ["reported", selectionMap(reported)],
    ["harness", aliasHarness ?? null],
    ["spend", [approved("approved_fast"), approved("approved_emergency"), meteredPolicy]],
    ["metered_approved", metered],
  ]);
  if (binding !== undefined)
    inputs.set(
      "binding",
      selectionMap({ run: binding.run || null, worker: binding.worker ?? null, executed }),
    );
  if (edit !== undefined) inputs.set("model_avoid_edit", edit);
  return gateDigest(inputs);
}

function selectionMap(selected: Record<string, string | null>): PyObject {
  const map = new Map<string, PyJson>();
  for (const [key, value] of Object.entries(selected)) {
    if (typeof value === "string") map.set(key, value);
    else map.set(key, null);
  }
  return map;
}
