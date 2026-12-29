import { strip } from "../../core/yaml.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { repoOf } from "../ledger/log-repo.ts";
import { defer } from "../review/node-round-helpers.ts";
import { policyFailures } from "../selection/policy-failures.ts";
import { PLAIN, splitItems } from "../selection/policy-fields.ts";
import { globCompiles, singleGlob } from "../selection/policy-risk.ts";
import { typedField } from "../selection/policy-typed.ts";
import { dropUnknown, type UnknownKeys } from "../selection/policy-version.ts";
import type { Json, TipPolicy } from "./entry.ts";

export { repoOf };

const SOURCE_ERROR = pythonRegex(
  String.raw`[\\*?\s]|^[/~]|(^|/)\.\.(/|$)|!?\[[^\]]*\]\(\s*<?[^)\s>]+>?(?:\s+"[^"]*")?\s*\)`,
);

/** `_parse_high_risk_field(check_fs=False)`; a glob Python's `re` refuses defers too. */
function riskRules(raw: string): Json {
  return splitItems(raw).map((item) => {
    const kind = item.startsWith("source:") ? "source" : item.startsWith("class:") ? "class" : "";
    const value = strip(item.slice(kind === "" ? 0 : kind.length + 1));
    const valid =
      kind === "source"
        ? value !== "" && !SOURCE_ERROR.test(value)
        : kind === "class"
          ? value !== ""
          : singleGlob(value) && globCompiles(value.startsWith("./") ? value.slice(2) : value);
    return valid ? { kind: kind || "glob", value } : defer("High risk");
  });
}

/** An option value without the wrapper that marks a Python float. */
function plain(value: unknown): Json {
  if (Array.isArray(value)) return value.map(plain);
  if (typeof value !== "object" || value === null) return value as Json;
  if ("\0float" in value) return value["\0float"] as number;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, plain(item)]));
}

const skipEntry = (item: string): Json => {
  const at = item.indexOf("->");
  return [strip(item.slice(0, at)), strip(item.slice(at + 2))];
};
const VALUES: Readonly<Record<string, (raw: string) => Json>> = {
  "Retro lanes": (raw) => JSON.parse(raw) as Json,
  "Retro land": (raw) => (raw.startsWith("`") ? strip(raw.slice(1, -1)) : raw),
  "Merged-result check": (raw) => JSON.parse(raw) as Json,
  "Merged-result env": (raw) => JSON.parse(raw) as Json,
  Prod: (raw) => splitItems(raw),
  "Review-skip": (raw) => splitItems(raw).map(skipEntry),
  "Report-acks": (raw) => raw === "true",
};

/** `parsed[key]` of `_load_repo_policy(check_fs=False)`; a value Python reports as invalid defers. */
export function tipField(key: string, raw: string, hasLanes: boolean, unknown: UnknownKeys): Json {
  if (PLAIN.includes(key) || (key === "Retro land" && !hasLanes)) return raw;
  if (key === "Models") return modelsField(raw);
  if (key === "High risk") return riskRules(raw);
  const field =
    key === "Known failures"
      ? policyFailures(raw)
      : typedField(key, raw, ".", (name, map) => dropUnknown(name, map, unknown));
  if (field.errors.length > 0) return defer(`tip ${key}`);
  if (field.list !== undefined) return field.list[0];
  if (field.values !== undefined) return plain(field.values);
  return VALUES[key]?.(raw) ?? raw;
}

/** `json.dumps(valid)` in `orch_gate_target._policy`: a compiled `Known failures` pattern makes the
 *  target unreadable, which holds landing. */
export function serializable(tip: TipPolicy): TipPolicy {
  const failures = tip.parsed["Known failures"];
  const kept = !tip.invalidFields.includes("Known failures");
  if (kept && Array.isArray(failures) && failures.length > 0)
    throw new TypeError("Object of type Pattern is not JSON serializable");
  return tip;
}

const MODEL_ARROW = pythonRegex(String.raw`^(.*?)\s*(?:→|->)\s*(.+)$`);
const MODEL_FAMILY = pythonRegex(String.raw`^family:([A-Za-z0-9_-]+)\s*(.*)$`);

function balanced(note: string): boolean {
  let depth = 0;
  for (const c of note) {
    if (c === "(") depth++;
    if (c === ")" && --depth < 0) return false;
  }
  return depth === 0;
}

function modelsField(raw: string): Json {
  return splitItems(raw).map((item) => {
    const arrow = MODEL_ARROW.exec(item);
    const task = strip(arrow?.[1] ?? "");
    const target = MODEL_FAMILY.exec(strip(arrow?.[2] ?? ""));
    const family = target?.[1]?.toLowerCase();
    if (task === "" || family === undefined) return defer("tip Models");
    const trailing = strip(target?.[2] ?? "");
    if (trailing === "") return { task, family, note: null };
    const note = trailing.slice(1, -1);
    if (!trailing.startsWith("(") || !trailing.endsWith(")") || !balanced(note))
      return defer("tip Models");
    return { task, family, note: strip(note) };
  });
}
