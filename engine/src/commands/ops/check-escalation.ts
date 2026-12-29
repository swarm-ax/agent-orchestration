import type { YamlMap, YamlValue } from "../../core/yaml.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { deferNow } from "../selection/types.ts";

const RULES = [
  ["orchestrator", "max_escalations", "int 0..3", 0, 3],
  ["orchestrator", "unflagged_findings", "int >= 1", 1, Infinity],
  ["orchestrator", "phase_effort", "on|off", 0, 0],
  ["escalation", "findings", "int >= 1", 1, Infinity],
  ["escalation", "max", "int 0..3", 0, 3],
] as const;

const printable = pythonRegex("^[ -~]{0,50}\\Z");

function display(value: YamlValue): string {
  if (typeof value === "boolean") return value ? "True" : "False";
  if (typeof value === "number" && Number.isSafeInteger(value)) return String(value);
  if (typeof value === "string" && printable.test(value)) return value;
  return deferNow("escalation preference value needs Python");
}

function copyMap(source: YamlMap): YamlMap {
  const copy = new Map<string, YamlValue>();
  source.forEach((value, key) => copy.set(key, value));
  return copy;
}

/** Remove the preferences we validate before checking the remaining assets. */
export function escalationPreferences(assets: YamlMap): {
  assets: YamlMap;
  namespace: string[];
  orchestrator: string[];
  phase: string[];
} {
  const prefs = assets.get("preferences");
  const layout: string[] = [];
  const orchestrator: string[] = [];
  const phase: string[] = [];
  if (!(prefs instanceof Map)) return { assets, namespace: layout, orchestrator, phase };
  const copy = copyMap(prefs);
  const esc = copy.get("escalation");
  if (esc !== undefined && !(esc instanceof Map)) {
    if (esc !== null) layout.push("assets preferences.escalation: must be a map");
    copy.delete("escalation");
  }
  for (const [namespace, key, expected, low, high] of RULES) {
    const group = copy.get(namespace);
    if (!(group instanceof Map) || !group.has(key)) continue;
    const value = group.get(key) ?? null;
    const valid =
      value === null ||
      (key === "phase_effort"
        ? value === "on" || value === "off"
        : typeof value === "number" &&
          Number.isSafeInteger(value) &&
          value >= low &&
          value <= high);
    if (!valid)
      (key === "max_escalations" ? orchestrator : phase).push(
        `assets preferences.${namespace}.${key}: bad value ${display(value)} (expected ${expected})`,
      );
    const next = copyMap(group);
    next.delete(key);
    copy.set(namespace, next);
  }
  return {
    assets: copyMap(assets).set("preferences", copy),
    namespace: layout,
    orchestrator,
    phase,
  };
}
