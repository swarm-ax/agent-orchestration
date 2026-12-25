// `_check_dispatch` for settings that are the receipt's and need no approval; else Python answers.
import { fileURLToPath } from "node:url";

import { preference, type YamlMap } from "../core/entry.ts";
import { pythonRegex } from "../parity/regex.ts";
import { loadCatalog } from "../reviewer-selection/catalog.ts";
import { avoidMatch, modelPolicy } from "../reviewer-selection/policy.ts";
import { resolver } from "../reviewer-selection/resolve.ts";
import { modelSnapshotBase } from "../reviewer-selection/text.ts";
import { isAscii, isPrintable, pyStrip } from "./pycompat.ts";
import { deferNow } from "./result.ts";

const CATALOG = new URL("../../../skills/agent-orchestration/catalog.yaml", import.meta.url);
const RUNG = pythonRegex(
  String.raw`^([A-Za-z0-9._-]+):([^@\s]+)@(none|low|medium|high|xhigh|max|ultra)\Z`,
);
const WHEN_CHOICES: Record<string, readonly string[]> = {
  complexity: ["trivial", "standard", "hard", "frontier"],
  risk: ["low", "medium", "high"],
  role: ["implementer", "reviewer", "orchestrator"],
};

export type Observed = Record<
  "provider" | "model" | "effort" | "tier" | "executed",
  string | undefined
>;

function value(raw: string | undefined): string {
  const text = raw === undefined ? "" : pyStrip(raw);
  const unknown = ["", "unknown", "unverified"].includes(text.toLowerCase());
  return !unknown && isAscii(text) && isPrintable(raw ?? "") ? text : deferNow("observed value");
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

/** Python's list-form provider aliases. A harness-scoped, malformed or ambiguous one depends on the
 * harness or is refused there, so it is left to Python. */
function providerAliases(assets: YamlMap): Map<string, string> {
  const aliases = new Map<string, string>();
  const providers = assets.get("providers");
  for (const entry of Array.isArray(providers) ? providers : []) {
    if (!(entry instanceof Map) || !entry.has("aliases")) continue;
    const id = entry.get("id") as string;
    const listed: unknown = entry.get("aliases");
    if (!Array.isArray(listed)) return deferNow("provider aliases");
    for (const alias of listed) {
      if (typeof alias !== "string" || !ALIAS.test(alias)) return deferNow("provider aliases");
      const key = alias.toLowerCase();
      const namesake = pool(assets, key)?.get("id") ?? id;
      if ((aliases.get(key) ?? id) !== id || namesake !== id) deferNow("provider aliases");
      aliases.set(key, id);
    }
  }
  return aliases;
}

/** Python `_pool_id` without harness overlays: the pool an alias names, the configured casing of a
 * pool, else `id` itself. */
function canonicalPool(assets: YamlMap, id: string): [string, YamlMap | undefined] {
  const named = providerAliases(assets).get(id.toLowerCase()) ?? id;
  const found = pool(assets, named);
  return [found === undefined ? named : (found.get("id") as string), found];
}

/** The assets ask Python to check, and name their avoided models as it reads them. */
function requirePlainChecks(assets: YamlMap): void {
  if ((preference(assets, "dispatch.verify") ?? "check") !== "check")
    deferNow("dispatch verification is not check");
  const models = assets.get("preferences");
  const namespace = models instanceof Map ? models.get("models") : undefined;
  if (namespace !== undefined && !(namespace instanceof Map)) deferNow("model preferences");
  const listed: unknown = preference(assets, "models.avoid") ?? [];
  if (!Array.isArray(listed) || listed.some((name) => typeof name !== "string" || name === ""))
    deferNow("models.avoid needs Python");
}

function validWhen(when: YamlMap, context: Readonly<Record<string, unknown>>): boolean {
  for (const [key, allowed] of when) {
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
): boolean {
  const matchesTarget = (target: unknown): boolean => {
    if (typeof target !== "string") return false;
    if (target === id) return true;
    if (target.endsWith(":*")) {
      const prefix = target.slice(0, -2);
      return ALIAS.test(prefix) && canonicalPool(assets, prefix)[0] === provider;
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
  observed: { model: string; executed: string | null; requested: string | undefined },
  assets: YamlMap,
  assetsPath: string,
  context: Readonly<Record<string, unknown>>,
): string {
  const catalog = loadCatalog(fileURLToPath(CATALOG), assetsPath);
  const resolve = resolver(catalog);
  const found = (name: string) => {
    const prefixes = observed.executed !== null;
    const [model, ambiguous] = resolve(name, prefixes, true);
    const base = modelSnapshotBase(name);
    return model !== undefined || ambiguous || base === name
      ? model
      : resolve(base, prefixes, true)[0];
  };
  const [want, got] = [found(mid), found(observed.model)];
  const canonical = want?.get("id");
  if (typeof canonical !== "string" || got?.get("id") !== canonical)
    return deferNow("model differs or is not in the catalog");
  const avoid = avoidMatch(assets, resolve);
  const asked = observed.executed === null ? canonical : (observed.requested ?? "");
  const names = [mid, canonical, observed.model, asked];
  if (names.some(avoid) || modelPolicy(chosen, mid, want, undefined, () => false) === "avoid")
    deferNow("avoided model");
  const rawGated = catalog.get("emergency_efforts");
  const gated = Array.isArray(rawGated) ? rawGated : ["max", "ultra"];
  const modelEmergency = want?.get("cost") === "emergency";
  const effortEmergency = gated.includes(effort);
  if (
    (modelEmergency || effortEmergency) &&
    !granted(assets, provider, canonical, effort, modelEmergency, effortEmergency, context)
  )
    deferNow("emergency");
  if (
    chosen !== undefined &&
    ![undefined, null, false].includes(chosen.get("pay_per_use") as boolean | null | undefined)
  )
    deferNow("metered pool");
  return canonical;
}

/** The settings Python records when the observation matches the receipt's rung and tier. */
export function verified(
  receipt: Readonly<Record<string, unknown>>,
  observed: Observed,
  assets: YamlMap,
  assetsPath: string,
): { provider: string; model: string; effort: string; executed: string | null } {
  requirePlainChecks(assets);
  const tier = receipt.service_tier;
  const rung = RUNG.exec(String(receipt.rung)) ?? deferNow("rung");
  const [, rawProvider = "", mid = "", effort = ""] = rung;
  const [provider, chosen] = canonicalPool(assets, rawProvider);
  const executed = observed.executed === undefined ? null : value(observed.executed);
  if (tier !== "default" || value(observed.tier).toLowerCase() !== "default")
    deferNow("a service tier other than default");
  const heard = value(observed.effort).toLowerCase();
  const [observedProvider] = canonicalPool(assets, value(observed.provider));
  if (observedProvider !== provider || heard !== effort)
    deferNow("provider or effort differs or needs approval");
  const reported = executed ?? value(observed.model);
  const spoken = { model: reported, executed, requested: observed.model };
  const model = approvedModel([provider, chosen, mid, effort], spoken, assets, assetsPath, receipt);
  return { provider, model, effort, executed };
}
