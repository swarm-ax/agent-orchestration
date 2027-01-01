import { pyRepr, strip } from "../../core/entry.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { repoOf } from "../ledger/log-repo.ts";
import { defer, deferralReason } from "../review/node-round-helpers.ts";
import { policyFailures } from "../selection/policy-failures.ts";
import { PLAIN, splitItems } from "../selection/policy-fields.ts";
import { policyRisk } from "../selection/policy-risk.ts";
import { typedField } from "../selection/policy-typed.ts";
import { dropUnknown, type UnknownKeys } from "../selection/policy-version.ts";
import type { Json, TipPolicy } from "./entry.ts";

export { repoOf };

type OkV = {
  readonly status: "ok";
  readonly parsed: Json;
  readonly warnings: string[];
  readonly errors: string[];
  readonly invalidFields: string[];
};
type DefV = {
  readonly status: "deferred";
  readonly reason: string;
  readonly parsed: null;
  readonly warnings: string[];
  readonly errors: string[];
  readonly invalidFields: string[];
};
type Validation = OkV | DefV;

const POLICY_LINK = pythonRegex(String.raw`!?\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)`);
const SOURCE_BAD = pythonRegex(String.raw`[\\*?\s]|^[/~]|(^|/)\.\.(/|$)`);
const DELIMITED = pythonRegex(String.raw`^/(?:\\.|[^\\/])*/`);
const RISK_EX = "example: High risk: db/migrations/**; source:<path>; class:<phrase>";
const MODEL_EX = "example: Models: ui → family:anthropic";
const MODEL_ARROW = pythonRegex(String.raw`^(.*?)\s*(?:→|->)\s*(.+)$`);
const MODEL_FAMILY = pythonRegex(String.raw`^family:([A-Za-z0-9_-]+)(?:\s*(.*))?$`);
const RERUN =
  "rerun the failed job or command once (references/verification.md); " +
  "if it fails again, diagnose it as a real failure";
const ok = (
  parsed: Json,
  warnings: string[] = [],
  errors: string[] = [],
  invalidFields: string[] = [],
): OkV => ({ status: "ok", parsed, warnings, errors, invalidFields });
const defRes = (reason: string): DefV => ({
  status: "deferred",
  reason,
  parsed: null,
  warnings: [],
  errors: [],
  invalidFields: [],
});
const runDeferred = (work: () => Validation): Validation => {
  try {
    return work();
  } catch (err) {
    const why = deferralReason(err);
    if (why !== undefined) return defRes(why);
    throw err;
  }
};

function checkSourceItem(item: string): { kind: string; value: string } | string {
  const p = strip(item.slice(7));
  if (p === "" || POLICY_LINK.test(p))
    return `High risk: source: takes a plain repo-relative path: ${pyRepr(item)} (${RISK_EX})`;
  if (SOURCE_BAD.test(p))
    return `High risk: invalid repo-relative path ${pyRepr(p)} in source: (${RISK_EX})`;
  return { kind: "source", value: p };
}

/** Reuses `policyRisk` diagnostics (no fs read for `source:`); reports Python-re globs as `deferred`. */
function validateHighRisk(raw: string, hasLanes: boolean, source: string): Validation {
  const parsed: { kind: string; value: string }[] = [];
  const [warnings, errors]: [string[], string[]] = [[], []];
  const freeErr = `High risk: free-text format is not supported (${RISK_EX})`;
  let free = false;
  return runDeferred(() => {
    for (const item of splitItems(raw)) {
      if (item.startsWith("source:")) {
        const res = checkSourceItem(item);
        if (typeof res === "string") errors.push(res);
        else parsed.push(res);
        continue;
      }
      const r = policyRisk(item, ".", source, hasLanes);
      warnings.push(...r.warnings);
      for (const e of r.errors)
        if (e === freeErr) free = true;
        else errors.push(e);
      for (const l of r.list?.[1] ?? []) {
        const at = l.indexOf(": ");
        parsed.push({ kind: l.slice(0, at), value: l.slice(at + 2) });
      }
    }
    if (free) errors.push(freeErr);
    return ok(free ? [] : parsed, warnings, errors, errors.length > 0 ? ["High risk"] : []);
  });
}

function knownRule(item: string): Record<string, string> {
  const lit = DELIMITED.exec(item)?.[0] ?? "";
  const rhs = strip(item.slice(lit.length + item.slice(lit.length).indexOf("=>") + 2));
  const display = lit.slice(1, -1);
  const base = { regex: display.replaceAll("\\/", "/"), display_regex: display };
  return rhs === "rerun"
    ? { ...base, action_kind: "rerun", action: RERUN }
    : { ...base, action_kind: "command", action: strip(rhs.slice(1, -1)) };
}

/** Reuses `policyFailures`; keeps valid rules beside errors and leaves `invalidFields` empty. */
function validateKnownFailures(raw: string): Validation {
  const parsed: Record<string, string>[] = [];
  const errors: string[] = [];
  const freeErr =
    "Known failures: free-text format is not supported (example: Known failures: /ETIMEDOUT/ => rerun)";
  let free = false;
  return runDeferred(() => {
    for (const item of splitItems(raw, true)) {
      const f = policyFailures(item);
      if (f.errors.length === 0) parsed.push(knownRule(item));
      for (const e of f.errors)
        if (e === freeErr) free = true;
        else errors.push(e);
    }
    if (free) errors.push(freeErr);
    return ok(free ? [] : parsed, [], errors, []);
  });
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
  return ok(free ? [] : parsed, [], errors, []);
}

/** Pure Python-parity validator for `_load_repo_policy(check_fs=False)` fields (Option A helper). */
export function validateTipField(
  key: string,
  raw: string,
  hasLanes: boolean,
  unknown: UnknownKeys,
  opts?: { readonly knownFamilies?: readonly string[]; readonly source?: string },
): Validation {
  if (PLAIN.includes(key) || (key === "Retro land" && !hasLanes)) return ok(raw);
  if (key === "Models") return validateModels(raw, opts?.knownFamilies ?? []);
  if (key === "High risk") return validateHighRisk(raw, hasLanes, opts?.source ?? "AGENTS.md");
  if (key === "Known failures") return validateKnownFailures(raw);
  return runDeferred(() => {
    const f = typedField(key, raw, ".", (name, map) => dropUnknown(name, map, unknown));
    const val =
      f.errors.length > 0
        ? null
        : f.list !== undefined
          ? f.list[0]
          : f.values !== undefined
            ? plain(f.values)
            : (VALUES[key]?.(raw) ?? raw);
    const inv =
      f.errors.length > 0 ? (f.invalidOption !== undefined ? [key, f.invalidOption] : [key]) : [];
    return ok(val, [], f.errors, inv);
  });
}

/** `parsed[key]` of `_load_repo_policy(check_fs=False)`; a value Python reports as invalid defers. */
export function tipField(key: string, raw: string, hasLanes: boolean, unknown: UnknownKeys): Json {
  const res =
    key === "High risk"
      ? validateHighRisk(raw, true, "AGENTS.md")
      : validateTipField(key, raw, hasLanes, unknown);
  if (res.status === "deferred") return defer(res.reason);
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
