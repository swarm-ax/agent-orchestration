// `_catalog_model_resolver`, `resolve_implementer` and `implementer_spellings`
// (orch_assets_models.py): resolve a spelling to a catalog model.
import { strip } from "../core/yaml.ts";
import { catalogModels, keyText, modelNames } from "./catalog.ts";
import type { Catalog, CatalogModel } from "./catalog.ts";
import { Defer, casefold, isSpace, modelSnapshotBase, modelSpellings, norm } from "./text.ts";

/** The model, and whether the match was ambiguous. */
export type Resolved = readonly [CatalogModel | undefined, boolean];
export type Resolve = (raw: string, prefixes: boolean, trim: boolean) => Resolved;

/** Resolve each spelling from longest to shortest (`_catalog_model_resolver`). */
export function resolver(catalog: Catalog): Resolve {
  const exact = new Map<string, CatalogModel>();
  for (const model of catalogModels(catalog)) {
    const id = keyText(model.get("id"));
    if (id !== undefined) exact.set(id, model);
  }
  const spellings = new Map<string, Map<string, CatalogModel>>();
  for (const [id, model] of Array.from(exact))
    for (const key of new Set([norm(id), ...modelNames(model).map(norm)])) {
      const matches = spellings.get(key) ?? new Map<string, CatalogModel>();
      matches.set(id, model);
      spellings.set(key, matches);
    }
  return (raw, prefixes, trim): Resolved => {
    if (typeof raw !== "string") throw new Defer("reviewer selection: a spelling is not a string");
    for (const spelling of prefixes ? modelSpellings(raw) : [trim ? strip(raw) : raw]) {
      const found = exact.get(spelling);
      if (found !== undefined) return [found, false];
      const matches = spellings.get(norm(spelling));
      if (matches !== undefined && matches.size > 0)
        return matches.size === 1 ? [[...matches.values()][0], false] : [undefined, true];
    }
    return [undefined, false];
  };
}

/** `_catalog_model_resolver(catalog)(spelling)`. */
export function resolveModel(catalog: Catalog, spelling: unknown): Resolved {
  if (typeof spelling !== "string")
    throw new Defer("reviewer selection: a spelling is not a string");
  return resolver(catalog)(spelling, true, true);
}

function hasSpace(text: string): boolean {
  for (let at = 0; at < text.length; at++) if (isSpace(text.charAt(at))) return true;
  return false;
}

/** The text after `@ effort`, removed as `re.sub(r"\s*@\s*\S+$", "", text)` does. */
function withoutEffort(text: string): string {
  for (let at = text.indexOf("@"); at >= 0; at = text.indexOf("@", at + 1)) {
    let from = at + 1;
    while (from < text.length && isSpace(text.charAt(from))) from++;
    const rest = text.slice(from);
    if (rest === "" || hasSpace(rest)) continue;
    let start = at;
    while (start > 0 && isSpace(text.charAt(start - 1))) start--;
    return text.slice(0, start);
  }
  return text;
}

const hasWordBetweenSpaces = (text: string): boolean => {
  const lower = text.toLowerCase();
  return ["and", "with"].some((word) => {
    for (let at = lower.indexOf(word); at >= 0; at = lower.indexOf(word, at + 1))
      if (
        at > 0 &&
        isSpace(text.charAt(at - 1)) &&
        at + word.length < text.length &&
        isSpace(text.charAt(at + word.length))
      )
        return true;
    return false;
  });
};

/** `implementer_spellings(impl_id)`: lookup spellings in priority order; none for a compound id. */
export function implementerSpellings(implementer: string): readonly string[] {
  if (typeof implementer !== "string")
    throw new Defer("reviewer selection: an implementer is not a string");
  // `re.I` treats dotless and dotted i as i; their handling stays in Python.
  if (implementer.includes("\u0131") || implementer.includes("\u0130"))
    throw new Defer("reviewer selection: a dotted or dotless i needs Python re.IGNORECASE");
  const base = withoutEffort(strip(implementer));
  if (
    base.includes("@") ||
    "+,;&|".split("").some((char) => implementer.includes(char)) ||
    hasWordBetweenSpaces(implementer)
  )
    return [];
  const folded = casefold(base);
  const stripped = folded.endsWith("-latest") ? folded.slice(0, -"-latest".length) : folded;
  return [...modelSpellings(base), ...modelSpellings(modelSnapshotBase(stripped))];
}

/** `resolve_implementer(catalog, impl_id)`. */
export function resolveImplementer(
  catalog: Catalog,
  implementer: string,
): CatalogModel | undefined {
  const resolve = resolver(catalog);
  for (const spelling of implementerSpellings(implementer)) {
    const [model, ambiguous] = resolve(spelling, false, false);
    if (model !== undefined || ambiguous) return model;
  }
  return undefined;
}
