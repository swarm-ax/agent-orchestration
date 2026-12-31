import { pyRepr } from "../../core/entry.ts";
import type { YamlMap } from "../../core/yaml.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { Defer, resolveModel } from "../../reviewer-selection/entry.ts";
import { deferNow } from "../selection/types.ts";
import { retirementWarnings } from "./check-prefs.ts";

export {
  availabilityLines,
  availableAssets,
  availablePairs,
  catalogHygiene,
  discoveryDriftLines,
  expandDiscovery,
  readDiscoveryText,
  type DiscoveryDiff,
} from "./check-available.ts";

const CAP = 10;
const PRINTABLE = pythonRegex(String.raw`^[ -~]*\Z`);
/** The catalog rules `check` reuses defer by throwing; this command defers its own way. */
export function plainCatalog<T>(run: () => T): T {
  try {
    return run();
  } catch (error) {
    if (error instanceof Defer) deferNow(error.message);
    throw error;
  }
}

export const capped = (items: string[], full: boolean): string[] =>
  full || items.length <= CAP
    ? items
    : [...items.slice(0, CAP), `… ${String(items.length - CAP)} more (rerun with --full)`];

/** `path` is the assets path as Python prints it. */
export function preferenceWarnings(
  assets: YamlMap,
  catalog: YamlMap,
  path: string,
  full: boolean,
  hygiene: readonly string[],
  groups: readonly string[],
  missing: string[],
): string[] {
  const preferences = assets.get("preferences");
  if (!(preferences instanceof Map))
    return capped([...groups, ...hygiene], full).map((note) => `warning: ${note}`);
  const models = preferences.get("models");
  const avoid = models instanceof Map ? models.get("avoid") : undefined;
  const entries = (Array.isArray(avoid) ? avoid : []).filter((entry) => typeof entry === "string");
  const avoided = entries.flatMap((entry) => {
    const [model, ambiguous] = resolveModel(catalog, entry);
    if (model !== undefined) return [];
    if (!PRINTABLE.test(path)) deferNow("the assets path needs Python");
    const reason = ambiguous ? "matches multiple catalog models" : "matches no catalog model";
    return [
      `preferences.models.avoid entry ${pyRepr(entry)} ${reason}; ` +
        `correct it to a catalog id or alias in ${path} if unintended`,
    ];
  });
  const lines = capped([...avoided, ...groups, ...hygiene], full).map((note) => `warning: ${note}`);
  if (missing.length > 0)
    lines.push(
      "warning: approvals reference providers absent from assets: " +
        capped(missing, full).join(", "),
    );
  return [...lines, ...retirementWarnings(assets)];
}
