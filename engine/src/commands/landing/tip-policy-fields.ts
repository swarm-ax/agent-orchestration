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

type Validation = {
  status: "ok" | "deferred";
  parsed: Json;
  warnings: string[];
  errors: string[];
  invalidFields: string[];
  reason?: string;
};

const POLICY_LINK = pythonRegex(String.raw`!?\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)`);
const SOURCE_BAD = pythonRegex(String.raw`[\\*?\s]|^[/~]|(^|/)\.\.(/|$)`);
const DELIMITED = pythonRegex(String.raw`^/(?:\\.|[^\\/])*/`);
const RISK_EX = "example: High risk: db/migrations/**; source:<path>; class:<phrase>";
const MODEL_EX = "example: Models: ui → family:anthropic";
const MODEL_ARROW = pythonRegex(String.raw`^(.*?)\s*(?:→|->)\s*(.+)$`);
const MODEL_FAMILY = pythonRegex(String.raw`^family:([A-Za-z0-9_-]+)(?:\s*(.*))?$`);
const RERUN =
  "rerun the failed job or command once (references/verification.md); if it fails again, diagnose it as a real failure";
const ok = (
  parsed: Json,
  warnings: string[] = [],
  errors: string[] = [],
  invalidFields: string[] = [],
): Validation => ({ status: "ok", parsed, warnings, errors, invalidFields });
const runDeferred = (work: () => Validation): Validation => {
  try {
    return work();
  } catch (err) {
    const reason = deferralReason(err);
    if (reason !== undefined) return { ...ok(null), status: "deferred", reason };
    throw err;
  }
};
const FREE_RISK = `High risk: free-text format is not supported (${RISK_EX})`;
const FREE_KNOWN =
  "Known failures: free-text format is not supported (example: Known failures: /ETIMEDOUT/ => rerun)";
const FREE_MODELS = `Models: free-text format is not supported (${MODEL_EX})`;
type Visit<T> = (it: string, push: (v: T) => void, w: string[], e: string[]) => void;
function collect<T>(
  raw: string,
  rx: boolean,
  freeErr: string,
  inv: string[],
  visit: Visit<T>,
  after?: (ps: T[], e: string[]) => void,
): Validation {
  const [ps, ws, es]: [T[], string[], string[]] = [[], [], []];
  let free = false;
  return runDeferred(() => {
    for (const it of splitItems(raw, rx)) {
      const le: string[] = [];
      visit(it, (v) => ps.push(v), ws, le);
      for (const e of le)
        if (e === freeErr) free = true;
        else es.push(e);
    }
    if (free) return ok([], ws, [...es, freeErr], inv);
    after?.(ps, es);
    return ok(ps as Json, ws, es, es.length > 0 ? inv : []);
  });
}
function checkSource(item: string): { kind: string; value: string } | string {
  const p = strip(item.slice(7));
  if (!p || POLICY_LINK.test(p))
    return `High risk: source: takes a plain repo-relative path: ${pyRepr(item)} (${RISK_EX})`;
  return SOURCE_BAD.test(p)
    ? `High risk: invalid repo-relative path ${pyRepr(p)} in source: (${RISK_EX})`
    : { kind: "source", value: p };
}
/** Lexical pass first (`check_fs=False`), then free-text discard, then glob compilation (`orch_policy.py:207`). */
const validateHighRisk = (raw: string, hasLanes: boolean, src: string): Validation =>
  collect<{ kind: string; value: string }>(
    raw,
    false,
    FREE_RISK,
    ["High risk"],
    (it, push, w, e) => {
      if (it.startsWith("source:")) {
        const r = checkSource(it);
        if (typeof r === "string") e.push(r);
        else push(r);
        return;
      }
      const r = policyRisk(it, ".", src, false);
      w.push(...r.warnings);
      e.push(...r.errors);
      for (const l of r.list?.[1] ?? [])
        push({ kind: l.slice(0, l.indexOf(": ")), value: l.slice(l.indexOf(": ") + 2) });
    },
    hasLanes
      ? (ps, e) => {
          for (const x of ps)
            if (x.kind === "glob") e.push(...policyRisk(x.value, ".", src, true).errors);
        }
      : undefined,
  );
function knownRule(item: string): Record<string, string> {
  const lit = DELIMITED.exec(item)?.[0] ?? "";
  const rhs = strip(item.slice(lit.length + item.slice(lit.length).indexOf("=>") + 2));
  const d = lit.slice(1, -1);
  return {
    regex: d.replaceAll("\\/", "/"),
    display_regex: d,
    action_kind: rhs === "rerun" ? "rerun" : "command",
    action: rhs === "rerun" ? RERUN : strip(rhs.slice(1, -1)),
  };
}
const validateKnownFailures = (raw: string): Validation =>
  collect<Record<string, string>>(raw, true, FREE_KNOWN, [], (it, push, _w, e) => {
    const f = policyFailures(it);
    if (f.errors.length === 0) push(knownRule(it));
    e.push(...f.errors);
  });
function plain(value: unknown): Json {
  if (Array.isArray(value)) return value.map(plain);
  if (typeof value !== "object" || value === null) return value as Json;
  return "\0float" in value
    ? (value["\0float"] as number)
    : Object.fromEntries(Object.entries(value).map(([k, v]) => [k, plain(v)]));
}
const skipEntry = (it: string): Json => [
  strip(it.slice(0, it.indexOf("->"))),
  strip(it.slice(it.indexOf("->") + 2)),
];
const VALUES: Readonly<Record<string, (raw: string) => Json>> = {
  "Retro lanes": (raw) => JSON.parse(raw) as Json,
  "Retro land": (raw) => (raw.startsWith("`") ? strip(raw.slice(1, -1)) : raw),
  "Merged-result check": (raw) => JSON.parse(raw) as Json,
  "Merged-result env": (raw) => JSON.parse(raw) as Json,
  Prod: (raw) => splitItems(raw),
  "Review-skip": (raw) => splitItems(raw).map(skipEntry),
  "Report-acks": (raw) => raw === "true",
};
const balanced = (s: string) => {
  let d = 0;
  for (const c of s) {
    if (c === "(") d++;
    if (c === ")" && --d < 0) return false;
  }
  return d === 0;
};
function parseModel(
  it: string,
  known: ReadonlySet<string>,
): { task: string; family: string; note: string | null } | string {
  const a = MODEL_ARROW.exec(it);
  if (!a) return `Models: free-text format is not supported (${MODEL_EX})`;
  const [task, rhs] = [strip(a[1] ?? ""), strip(a[2] ?? "")];
  if (!task) return `Models: missing task type before '→' in ${pyRepr(it)} (${MODEL_EX})`;
  const fm = MODEL_FAMILY.exec(rhs);
  if (!fm)
    return rhs.toLowerCase().startsWith("family:")
      ? `Models: invalid family spec in ${pyRepr(it)} (${MODEL_EX})`
      : `Models: free-text format is not supported (${MODEL_EX})`;
  const family = (fm[1] ?? "").toLowerCase();
  if (known.size > 0 && !known.has(family))
    return `Models: unknown family ${pyRepr(family)} (known: ${[...known].sort().join(", ")}; ${MODEL_EX})`;
  const rest = strip(fm[2] ?? "");
  const note = rest.slice(1, -1);
  if (rest && (!rest.startsWith("(") || !rest.endsWith(")") || !balanced(note)))
    return `Models: unexpected trailing text ${pyRepr(rest)} in ${pyRepr(it)} (wrap notes in parentheses; example: Models: ui → family:anthropic (note))`;
  return { task, family, note: rest ? strip(note) : null };
}
const validateModels = (raw: string, knownFamilies: readonly string[]): Validation => {
  const known = new Set(knownFamilies);
  return collect<{ task: string; family: string; note: string | null }>(
    raw,
    false,
    FREE_MODELS,
    [],
    (it, push, _w, e) => {
      const r = parseModel(it, known);
      if (typeof r === "string") e.push(r);
      else push(r);
    },
  );
};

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
  if (res.status === "deferred") return defer(res.reason ?? key);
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
