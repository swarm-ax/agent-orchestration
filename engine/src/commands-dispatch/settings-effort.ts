import { parsePme } from "../commands/review/ledger-fields.ts";
import type { YamlMap, YamlValue } from "../core/entry.ts";
import { offerModel } from "../reviewer-selection/offers.ts";
import { effortsEntry } from "../reviewer-selection/policy.ts";
import { resolver, type Resolve } from "../reviewer-selection/resolve.ts";
import { norm } from "../reviewer-selection/text.ts";
import { isAscii, pyStrip } from "./pycompat.ts";
import { deferNow } from "./result.ts";
import { canonicalPool, efforts, snapshotResolver } from "./settings-normalize.ts";
import type { Selection, SettingsScope } from "./settings-recovery.ts";

function isSingleModel(
  scope: SettingsScope,
  pool: YamlMap,
  resolve: Resolve,
  expected: Selection,
  canonId: string,
  candidates: unknown,
): boolean {
  const overrides = pool.get("model_efforts");
  if (overrides instanceof Map && overrides.size > 0) return false;
  const identify = (name: string) => {
    const id = resolve(name, true, true)[0]?.get("id");
    return typeof id === "string" ? "id:" + id : "norm:" + norm(name);
  };
  const groups = pool.get("groups");
  const names = (Array.isArray(groups) ? groups : []).flatMap((group) => {
    const models = group instanceof Map ? group.get("models") : undefined;
    return Array.isArray(models)
      ? models.filter((name): name is string => typeof name === "string" && pyStrip(name) !== "")
      : [];
  });
  if (names.length === 0) return false;
  const desired = identify(canonId);
  if (names.some((name) => identify(name) !== desired)) return false;
  return !(Array.isArray(candidates) ? candidates : []).some((candidate) => {
    const parsed = parsePme(candidate);
    if (parsed === undefined) return false;
    const provider = canonicalPool(scope.assets, parsed[0], scope.aliasHarness)[0];
    return (
      provider.toLowerCase() === expected.provider.toLowerCase() && identify(parsed[1]) !== desired
    );
  });
}

function offeredEfforts(raw: unknown): Set<string> | undefined {
  if (!Array.isArray(raw)) return undefined;
  return new Set(
    raw.flatMap((value) => {
      if (typeof value !== "string") return [];
      if (!isAscii(value)) deferNow("dispatch effort names need Python");
      return [value.toLowerCase()];
    }),
  );
}

export function effortEdit(
  scope: SettingsScope,
  expected: Selection,
  observed: string,
  path: string,
  candidates: unknown,
): string {
  const { assets, catalog, aliasHarness } = scope;
  const [, configured] = canonicalPool(assets, expected.provider, aliasHarness);
  const pool = configured ?? new Map<string, YamlValue>();
  const resolve = resolver(catalog);
  const model =
    offerModel(resolve, expected.model, pool) ??
    offerModel(snapshotResolver(catalog), expected.model, pool);
  if (model === undefined && pool.has("model_efforts"))
    deferNow("effort edit for an unresolved model");
  const entry =
    model === undefined ? undefined : effortsEntry(pool, expected.model, model, resolve);
  const offered = offeredEfforts(entry === undefined ? pool.get("efforts") : entry.offered);
  const scores = model?.get("scores");
  const valid = efforts
    .slice(0, efforts.indexOf(observed) + 1)
    .filter(
      (effort) =>
        scores instanceof Map &&
        typeof scores.get(effort) === "number" &&
        (offered?.has(effort) ?? true),
    );
  if (!valid.includes(observed)) valid.push(observed);
  const value = `[${valid.join(", ")}]`;
  const id = model?.get("id");
  const canonId = typeof id === "string" ? id : expected.model;
  const base = `providers[${expected.provider}]`;
  const target = isSingleModel(scope, pool, resolve, expected, canonId, candidates)
    ? `${base}.efforts`
    : `${base}.model_efforts[${entry?.key ?? canonId}]`;
  if (
    entry !== undefined &&
    offered?.size === valid.length &&
    valid.every((effort) => offered.has(effort))
  ) {
    if (entry.key !== canonId)
      return `rename ${target} to ${base}.model_efforts[${canonId}]: ${value} in ${path}, then rerun select`;
    return `${target} is already ${value} in ${path}; rerun select so the offered efforts apply`;
  }
  return `set ${target}: ${value} in ${path}; adjust the list to what the harness accepts, then rerun select`;
}
