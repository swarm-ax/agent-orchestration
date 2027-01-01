import { pyRepr, strip } from "../../core/entry.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { repoOf } from "../ledger/log-repo.ts";
import { defer } from "../review/node-round-helpers.ts";
import { policyFailures } from "../selection/policy-failures.ts";
import { PLAIN, splitItems } from "../selection/policy-fields.ts";
import { globCompiles } from "../selection/policy-risk.ts";
import { typedField } from "../selection/policy-typed.ts";
import { dropUnknown, type UnknownKeys } from "../selection/policy-version.ts";
import type { Json, TipPolicy } from "./entry.ts";

export { repoOf };

type Validation = {
  readonly parsed: Json;
  readonly warnings: string[];
  readonly errors: string[];
  readonly invalidField: boolean;
};

const POLICY_LINK = pythonRegex(String.raw`!?\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)`);
const SOURCE_BAD = pythonRegex(String.raw`[\\*?\s]|^[/~]|(^|/)\.\.(/|$)`);
const SPACE = pythonRegex(String.raw`\s`);
const RISK_EX = "example: High risk: db/migrations/**; source:<path>; class:<phrase>";
const MODEL_EX = "example: Models: ui → family:anthropic";
const MODEL_ARROW = pythonRegex(String.raw`^(.*?)\s*(?:→|->)\s*(.+)$`);
const MODEL_FAMILY = pythonRegex(String.raw`^family:([A-Za-z0-9_-]+)(?:\s*(.*))?$`);
const ok = (parsed: Json, errors: string[] = [], invalidField = false): Validation => ({
  parsed,
  warnings: [],
  errors,
  invalidField,
});

function globErr(item: string): string | undefined {
  const s = pyRepr(item);
  if (item.startsWith("/") || item.startsWith("~")) return `glob must be repo-relative: ${s}`;
  if (item.split("/").includes("..")) return `glob must not contain '..': ${s}`;
  if (item.includes("***")) return `invalid glob '***' in ${s}`;
  if (item.includes(":")) return `unknown prefix in ${s}`;
  if (item.split("[").length !== item.split("]").length || item.includes("[]"))
    return `invalid character class in glob ${s}`;
  return undefined;
}

function riskItem(item: string): [string, string, string | undefined] {
  if (item.startsWith("source:")) {
    const p = strip(item.slice(7));
    if (p === "" || POLICY_LINK.test(p))
      return ["source", p, `source: takes a plain repo-relative path: ${pyRepr(item)}`];
    if (SOURCE_BAD.test(p))
      return ["source", p, `invalid repo-relative path ${pyRepr(p)} in source:`];
    return ["source", p, undefined];
  }
  if (item.startsWith("class:")) {
    const p = strip(item.slice(6));
    return ["class", p, p === "" ? "empty phrase after 'class:'" : undefined];
  }
  if (item.includes("{") || item.includes("}"))
    return [
      "glob",
      item,
      `brace expansion unsupported in ${pyRepr(item)}; list each glob with ';'`,
    ];
  if (POLICY_LINK.test(item) || item.includes(",") || SPACE.test(item))
    return ["free", item, undefined];
  return ["glob", item, globErr(item)];
}

/** `_parse_high_risk_field(check_fs=False)` plus `orch_policy.py`'s Retro-lanes glob check. */
function validateHighRisk(raw: string, hasLanes: boolean): Validation {
  const parsed: { kind: string; value: string }[] = [];
  const errors: string[] = [];
  let free = false;
  for (const item of splitItems(raw)) {
    const [kind, value, err] = riskItem(item);
    if (kind === "free") free = true;
    else if (err !== undefined) errors.push(`High risk: ${err} (${RISK_EX})`);
    else parsed.push({ kind, value });
  }
  if (free) errors.push(`High risk: free-text format is not supported (${RISK_EX})`);
  const accepted = free ? [] : parsed;
  if (hasLanes) {
    for (const item of accepted) {
      const g = item.value.startsWith("./") ? item.value.slice(2) : item.value;
      if (item.kind === "glob" && !globCompiles(g))
        errors.push(
          `High risk: invalid glob ${pyRepr(item.value)} (see references/repo-policy.md)`,
        );
    }
  }
  return ok(accepted, errors, errors.length > 0);
}

/** An option value without the wrapper that marks a Python float. */
function plain(value: unknown): Json {
  if (Array.isArray(value)) return value.map(plain);
  if (typeof value !== "object" || value === null) return value as Json;
  if ("\0float" in value) return value["\0float"] as number;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, plain(v)]));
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

function balanced(note: string): boolean {
  let depth = 0;
  for (const c of note) {
    if (c === "(") depth++;
    if (c === ")" && --depth < 0) return false;
  }
  return depth === 0;
}

/** `_parse_models_field`; never adds `Models` to `invalid_fields`. */
function validateModels(raw: string, knownFamilies: readonly string[]): Validation {
  const known = new Set(knownFamilies);
  const parsed: { task: string; family: string; note: string | null }[] = [];
  const errors: string[] = [];
  let free = false;
  for (const item of splitItems(raw)) {
    const arrow = MODEL_ARROW.exec(item);
    if (arrow === null) {
      free = true;
      continue;
    }
    const [task, rhs] = [strip(arrow[1] ?? ""), strip(arrow[2] ?? "")];
    if (task === "") {
      errors.push(`Models: missing task type before '→' in ${pyRepr(item)} (${MODEL_EX})`);
      continue;
    }
    const fm = MODEL_FAMILY.exec(rhs);
    if (fm === null) {
      if (rhs.toLowerCase().startsWith("family:"))
        errors.push(`Models: invalid family spec in ${pyRepr(item)} (${MODEL_EX})`);
      else free = true;
      continue;
    }
    const family = (fm[1] ?? "").toLowerCase();
    if (known.size > 0 && !known.has(family)) {
      errors.push(
        `Models: unknown family ${pyRepr(family)} (known: ${[...known].sort().join(", ")}; ${MODEL_EX})`,
      );
      continue;
    }
    const rest = strip(fm[2] ?? "");
    const note = rest.slice(1, -1);
    if (rest !== "" && (!rest.startsWith("(") || !rest.endsWith(")") || !balanced(note))) {
      errors.push(
        `Models: unexpected trailing text ${pyRepr(rest)} in ${pyRepr(item)} (wrap notes in parentheses; example: Models: ui → family:anthropic (note))`,
      );
      continue;
    }
    parsed.push({ task, family, note: rest === "" ? null : strip(note) });
  }
  if (free) errors.push(`Models: free-text format is not supported (${MODEL_EX})`);
  return ok(free ? [] : parsed, errors, false);
}

/** Pure Python-parity validator for `_load_repo_policy(check_fs=False)` fields (Option A helper). */
export function validateTipField(
  key: string,
  raw: string,
  hasLanes: boolean,
  unknown: UnknownKeys,
  knownFamilies: readonly string[] = [],
): Validation {
  if (PLAIN.includes(key) || (key === "Retro land" && !hasLanes)) return ok(raw);
  if (key === "Models") return validateModels(raw, knownFamilies);
  if (key === "High risk") return validateHighRisk(raw, hasLanes);
  if (key === "Known failures") {
    const f = policyFailures(raw);
    return ok(f.errors.length > 0 ? [] : (f.list?.[0] ?? []), f.errors, false);
  }
  const f = typedField(key, raw, ".", (name, map) => dropUnknown(name, map, unknown));
  const val =
    f.errors.length > 0
      ? null
      : f.list !== undefined
        ? f.list[0]
        : f.values !== undefined
          ? plain(f.values)
          : (VALUES[key]?.(raw) ?? raw);
  return ok(val, f.errors, f.errors.length > 0);
}

/** `parsed[key]` of `_load_repo_policy(check_fs=False)`; a value Python reports as invalid defers. */
export function tipField(key: string, raw: string, hasLanes: boolean, unknown: UnknownKeys): Json {
  const res =
    key === "High risk"
      ? validateHighRisk(raw, true)
      : validateTipField(key, raw, hasLanes, unknown);
  const reason = key === "High risk" ? "High risk" : `tip ${key}`;
  return res.errors.length > 0 ? defer(reason) : res.parsed;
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
