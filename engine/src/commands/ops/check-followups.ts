import type { YamlMap, YamlValue } from "../../core/yaml.ts";
import { fieldText } from "../../outcomes/need-match.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { truthy } from "../../reviewer-selection/catalog.ts";

const KINDS: readonly YamlValue[] = ["ui-review", "preferred-review", "resume"];
const PRINTABLE = pythonRegex(String.raw`^[ -~]*\Z`);
const TIER = pythonRegex(String.raw`^t[1-4]\Z`);
const STAMP = pythonRegex(
  String.raw`^[1-9][0-9]{3}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.([0-9]{3}|[0-9]{6}))?(Z|[+-]([01][0-9]|2[0-3]):[0-5][0-9])\Z`,
);
const text = (value: YamlValue | undefined): value is string =>
  typeof value === "string" && value !== "";

/** A time with an offset in a form every `fromisoformat` reads, on a date that exists. */
export function stamped(value: YamlValue): boolean {
  if (typeof value !== "string" || !STAMP.test(value)) return false;
  const local = value.slice(0, 19);
  const at = Date.parse(`${local}Z`);
  return !Number.isNaN(at) && new Date(at).toISOString().startsWith(local);
}

function plainNeed(value: string, families: ReadonlySet<string>): boolean {
  if (!PRINTABLE.test(value)) return false;
  const need = value.trim().toLowerCase();
  if (need.startsWith("provider:")) {
    const parts = need.slice("provider:".length).split("/");
    const named = parts.filter((part) => part.trim() !== "").length;
    return named === 2 || named === 3;
  }
  if (!need.startsWith("!")) return true;
  const [family = "", ...tier] = need.slice(1).split("/");
  return families.has(family) && TIER.test(tier.join("/"));
}

/**
 * Top-level `followups` that `check` reports nothing about. Python reads no other key of an entry
 * without `--available`.
 */
export function plainFollowups(value: YamlValue | undefined, catalog: YamlMap): boolean {
  if (value === undefined || value === null) return true;
  if (!Array.isArray(value)) return false;
  const models = catalog.get("models");
  const families = new Set<string>();
  for (const model of Array.isArray(models) ? models : []) {
    const family = model instanceof Map ? model.get("family") : undefined;
    if (typeof family === "string") families.add(family.toLowerCase());
  }
  return value.every((entry) => {
    if (!(entry instanceof Map)) return false;
    const need = entry.get("needs");
    if (!KINDS.includes(entry.get("kind") ?? null) || !text(entry.get("ref"))) return false;
    if (!truthy(need) || !plainNeed(fieldText(entry, "needs"), families)) return false;
    return (
      ["recorded_at", "seen_at"].every(
        (key) => !entry.has(key) || stamped(entry.get(key) ?? null),
      ) &&
      ["on_recovery", "fail_on_low"].every(
        (key) => !entry.has(key) || typeof entry.get(key) === "boolean",
      )
    );
  });
}
