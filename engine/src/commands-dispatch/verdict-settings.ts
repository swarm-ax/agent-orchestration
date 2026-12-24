// `_check_dispatch` (orch_dispatch_check.py) for the one answer this slice gives: the observed
// settings are the selected ones and need no approval. A mismatch, a missing setting, an avoided
// model, a metered pool, an emergency effort or model and a fast tier are Python's.
import { fileURLToPath } from "node:url";

import { preference, type YamlMap } from "../core/entry.ts";
import { loadCatalog } from "../reviewer-selection/catalog.ts";
import { avoidMatch, modelPolicy } from "../reviewer-selection/policy.ts";
import { resolver } from "../reviewer-selection/resolve.ts";
import { modelSnapshotBase } from "../reviewer-selection/text.ts";
import { isAscii, isPrintable, providerModelEffort, pyStrip } from "./pycompat.ts";
import { deferNow } from "./result.ts";

const CATALOG = new URL("../../../skills/agent-orchestration/catalog.yaml", import.meta.url);
const EFFORTS = ["low", "medium", "high", "xhigh"];

export type Observed = {
  provider: string | undefined;
  model: string | undefined;
  effort: string | undefined;
  tier: string | undefined;
  executed: string | undefined;
};

export type Settings = { provider: string; model: string; effort: string; tier: string };

function value(raw: string | undefined): string {
  const text = raw === undefined ? "" : pyStrip(raw);
  const unknown = ["", "unknown", "unverified"].includes(text.toLowerCase());
  return !unknown && isAscii(text) && isPrintable(raw ?? "") ? text : deferNow("observed value");
}

function pool(assets: YamlMap, id: string): YamlMap {
  const providers = assets.get("providers");
  const found = (Array.isArray(providers) ? providers : []).find(
    (entry): entry is YamlMap => entry instanceof Map && entry.get("id") === id,
  );
  return found ?? deferNow("provider is not a configured pool");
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

/** An `approved_emergency` grant of the model itself, for good, whose `when` the receipt meets. */
function granted(assets: YamlMap, id: string, context: Readonly<Record<string, unknown>>): boolean {
  const entries = preference(assets, "approved_emergency");
  return (Array.isArray(entries) ? entries : []).some((entry) => {
    if (!(entry instanceof Map)) return entry === id;
    const when = entry.get("when");
    if (entry.get("target") !== id || entry.size !== 2 || !(when instanceof Map)) return false;
    let met = true;
    for (const [key, allowed] of when) {
      const own = ["complexity", "risk", "role"].includes(key) ? context[key] : undefined;
      met &&= typeof own === "string" && Array.isArray(allowed) && allowed.includes(own);
    }
    return met;
  });
}

/** The catalog ID both spellings name, when nothing asks for an approval or avoids the model. */
function approvedModel(
  [provider, mid, effort]: readonly [string, string, string],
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
  const chosen = pool(assets, provider);
  const spellings = [mid, canonical, observed.model];
  if (observed.executed !== null) spellings.push(observed.requested ?? "");
  if (spellings.some(avoid) || modelPolicy(chosen, mid, want, undefined, () => false) === "avoid")
    deferNow("avoided model");
  const gated = catalog.get("emergency_efforts");
  const emergency =
    want?.get("cost") === "emergency" || (Array.isArray(gated) && gated.includes(effort));
  if (emergency && !granted(assets, canonical, context)) deferNow("emergency");
  if (![undefined, null, false].includes(chosen.get("pay_per_use") as boolean | null | undefined))
    deferNow("metered pool");
  return canonical;
}

/** The settings Python records when the observation matches the receipt's rung and tier. */
export function verified(
  receipt: Readonly<Record<string, unknown>>,
  observed: Observed,
  assets: YamlMap,
  assetsPath: string,
): { expected: Settings; reported: Settings; executed: string | null } {
  requirePlainChecks(assets);
  const tier = receipt.service_tier;
  const selected = providerModelEffort(String(receipt.rung)) ?? deferNow("rung");
  const [provider, , effort] = selected;
  const executed = observed.executed === undefined ? null : value(observed.executed);
  if (tier !== "default" || value(observed.tier).toLowerCase() !== "default")
    deferNow("a service tier other than default");
  const heard = value(observed.effort).toLowerCase();
  if (value(observed.provider) !== provider || heard !== effort || !EFFORTS.includes(effort))
    deferNow("provider or effort differs or needs approval");
  const reported = executed ?? value(observed.model);
  const spoken = { model: reported, executed, requested: observed.model };
  const model = approvedModel(selected, spoken, assets, assetsPath, receipt);
  const settings = { provider, model, effort, tier: "default" };
  return { expected: settings, reported: settings, executed };
}
