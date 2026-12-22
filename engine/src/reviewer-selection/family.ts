// `review_family`, `_review_families` and `_review_discovery` (orch_assets_models.py,
// orch_dispatch_reviewer.py).
import { strip } from "../core/yaml.ts";
import type { CatalogModel } from "./catalog.ts";
import { casefold } from "./text.ts";

/** `review_family(model)`: the casefolded family, or undefined. */
export function family(model: CatalogModel | undefined): string | undefined {
  const value = model?.get("family");
  if (typeof value !== "string") return undefined;
  const folded = casefold(strip(value));
  return folded === "" ? undefined : folded;
}

/** `_review_families(models)`: the families of rated models. */
export function families(models: readonly CatalogModel[] | undefined): ReadonlySet<string> {
  const found = new Set<string>();
  for (const model of models ?? []) {
    const name = family(model);
    if (name !== undefined && model.get("rating") !== "unrated") found.add(name);
  }
  return found;
}

/** The select options `_review_discovery` reads (`--review-discovery`, else `--available`). */
export type DiscoveryOptions = {
  readonly reviewDiscovery?: unknown;
  readonly available?: unknown;
};

/** `_review_discovery(a)`: the offered `provider:model` pairs, or undefined without the flag. */
export function discovery(options: DiscoveryOptions): readonly string[] | undefined {
  const raw =
    typeof options.reviewDiscovery === "string"
      ? options.reviewDiscovery
      : typeof options.available === "string"
        ? options.available
        : undefined;
  if (raw === undefined) return undefined;
  return raw
    .split(",")
    .map(strip)
    .filter((pair) => pair !== "");
}
