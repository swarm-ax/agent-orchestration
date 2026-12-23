// The default `history` listing over one plain ledger file (`_history_report`, `read_ledger_refs`
// and `history_line` in orch_ledger_reports.py and orch_ledger.py). Read only. Anything Python
// could answer differently defers.
import { lstatSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";

import type { YamlMap, YamlValue } from "../../core/entry.ts";
import { strip as pyStrip } from "../../core/yaml.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { readIfPresent } from "../ops/files.ts";
import { deferNow } from "../shared/result.ts";
import { isAbsent } from "../shared/sandbox.ts";
import { logAssets } from "./log-assets.ts";
import { rotated } from "./store.ts";

const MAX_BYTES = 1024 * 1024;
const MAX_INT = 2 ** 31 - 1;
const EFFORTS = ["none", "low", "medium", "high", "xhigh", "max", "ultra"];
const CHOICES: readonly (readonly [string, readonly string[]])[] = [
  ["policy", ["ending", "spend-first", "normal", "preserve", "avoid"]],
  ["status", ["ok", "low", "exhausted"]],
  ["service_tier", ["default", "fast", "fast-when-approved"]],
];
/** `NON_ATTEMPT_EVENTS`: rows that are not attempts. */
const NON_ATTEMPTS = (
  "gate usage quota-sample runtime-evidence capacity identity-correction stalled-tick board-nudge " +
  "escalate friction retro retro-upstream dispatch select-receipt select-floor dispatch-check " +
  "dispatch-exempt dispatch-hold instance-hold filing review-round review-cap merge-review-chain " +
  "self-review report implementation revert"
).split(" ");
const ROLES = ["implementer", "reviewer", "orchestrator", "unknown"];
const CONVERSATION_RULES = ["owner-steers", "other-repo", "stacked", "phases", "children", "hours"];
const PRINTABLE = pythonRegex(String.raw`^[\x20-\x7e]*\Z`);
const PATH_LIKE = pythonRegex(String.raw`^(?:[/~\\]|\.\.?\/|[A-Za-z]:)`);
const UNSAFE = pythonRegex(String.raw`[^A-Za-z0-9._#:-]+`);
const EDGE_DASHES = pythonRegex(String.raw`^-+|-+\Z`);
const TRAILING_SLASHES = pythonRegex(String.raw`[\/\\]+\Z`);
const SPACE = pythonRegex(String.raw`\s`);
const JSON_STRING = pythonRegex(String.raw`("(?:[^"\\]|\\.)*")`);
const BETWEEN = pythonRegex(String.raw`[{}\[\]:, \t\n\r]+`);
const NUMERIC = pythonRegex(String.raw`^-?[0-9]`);
const FRACTION = pythonRegex(String.raw`[.eE]`);

type Row = Map<string, unknown>;
type Followup = { ref: string; kind: string };
export type HistoryAssets = { folder: string; followups: Followup[] };
type Run = {
  pos: number;
  select?: Row | undefined;
  complete?: Row | undefined;
  reviewer?: string | undefined;
};
export type HistoryQuery = { want: string; last: number | null; role: string; full: boolean };

/** Python falsiness of a JSON value. */
function truthy(value: unknown): boolean {
  if (value === undefined || value === null || value === false || value === 0 || value === "")
    return false;
  return typeof value !== "object" || Object.keys(value).length > 0;
}

const str = (value: unknown, fallback: string): string => {
  if (value === undefined) return fallback;
  return typeof value === "string" ? value : deferNow("value needs Python's str()");
};

function cleanRef(ref: string): string {
  let label = pyStrip(ref);
  if (PATH_LIKE.test(label)) {
    const trimmed = label.replace(TRAILING_SLASHES, "");
    label = trimmed.slice(trimmed.lastIndexOf("/") + 1);
  }
  return label.split(UNSAFE).join("-").split(EDGE_DASHES).join("").slice(0, 64) || "item";
}

function efforts(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    new Set(value).size === value.length &&
    value.every((item) => typeof item === "string" && EFFORTS.includes(item))
  );
}

function choices(map: YamlMap): void {
  for (const [field, allowed] of CHOICES) {
    const value = map.get(field);
    if (value !== undefined && !(typeof value === "string" && allowed.includes(value)))
      deferNow("assets choice warnings are Python's");
  }
}

function checkEfforts(pool: YamlMap): void {
  if (pool.has("efforts") && !efforts(pool.get("efforts")))
    deferNow("efforts warnings are Python's");
  if (!pool.has("model_efforts")) return;
  const models = pool.get("model_efforts");
  if (!(models instanceof Map)) deferNow("model_efforts warnings are Python's");
  for (const [id, list] of models)
    if (pyStrip(String(id)) === "" || !efforts(list))
      deferNow("model_efforts warnings are Python's");
}

/** Every shape for which `_provider_choice_errors` is certain to stay silent. */
function checkPool(pool: YamlValue): void {
  if (!(pool instanceof Map) || typeof pool.get("id") !== "string" || pool.get("id") === "")
    deferNow("provider entry needs Python");
  choices(pool);
  checkEfforts(pool);
  const probe = pool.get("probe");
  if (probe !== undefined && !(probe instanceof Map && !probe.has("home")))
    deferNow("probe warnings are Python's");
  const limit = pool.get("max_concurrent");
  if (limit !== undefined && limit !== null && !(Number.isInteger(limit) && Number(limit) > 0))
    deferNow("max_concurrent warnings are Python's");
  const groups = pool.get("groups") ?? [];
  if (!Array.isArray(groups)) deferNow("groups need Python");
  for (const group of groups) {
    if (!(group instanceof Map)) deferNow("groups need Python");
    choices(group);
  }
}

function followupsOf(assets: YamlMap): Followup[] {
  const list = assets.get("followups") ?? [];
  if (!Array.isArray(list)) return deferNow("followups need Python");
  return list.flatMap((entry): Followup[] => {
    if (!(entry instanceof Map)) return [];
    const ref = entry.get("ref");
    if (ref === undefined || ref === null) return [];
    if (typeof ref !== "string") return deferNow("followup ref needs Python's str()");
    const kind = entry.get("kind");
    const shown = kind === undefined ? "review" : typeof kind === "string" ? kind : undefined;
    return [{ ref: cleanRef(ref), kind: shown ?? deferNow("followup kind needs Python") }];
  });
}

/** assets.yaml, only in the shapes that change nothing but the pending follow-ups. */
export function historyAssets(
  cwd: string,
  given: string,
  env: Readonly<Record<string, string | undefined>>,
): HistoryAssets {
  if (given.endsWith("/") || given.split("/").includes("..")) deferNow("assets path needs Python");
  const { path, assets } = logAssets(cwd, given, env);
  if (assets.has("harnesses")) deferNow("harness overlays need Python");
  const pools = assets.get("providers") ?? [];
  if (!Array.isArray(pools)) deferNow("providers need Python");
  for (const pool of pools) checkPool(pool);
  return { folder: dirname(path), followups: followupsOf(assets) };
}

/**
 * Refuses what `json.loads` reads differently from `JSON.parse` or what the listing cannot carry:
 * a repeated key, an integer above 2**31-1 and a `findings` that is not an integer.
 */
function checkJson(line: string): void {
  const scopes: Set<string>[] = [];
  let key = "";
  const parts = line.split(JSON_STRING);
  for (let at = 0; at < parts.length; at++) {
    const part = parts[at] ?? "";
    if (at % 2 === 1) {
      if (!pyStrip(parts[at + 1] ?? "").startsWith(":")) continue;
      key = String(JSON.parse(part));
      const keys = scopes[scopes.length - 1];
      if (keys === undefined || keys.has(key)) deferNow("duplicate JSON key");
      keys.add(key);
      continue;
    }
    for (const char of part) {
      if (char === "{") scopes.push(new Set());
      else if (char === "}") scopes.pop();
    }
    for (const token of part.split(BETWEEN)) {
      if (!NUMERIC.test(token)) continue;
      const whole = !FRACTION.test(token);
      if (whole && Math.abs(Number(token)) > MAX_INT) deferNow("large integer");
      if (!whole && key === "findings") deferNow("findings is not an integer");
    }
  }
}

/** The rows of the one active ledger file; a split, rotated, linked or damaged one defers. */
function rowsOf(folder: string): Row[] {
  if (isAbsent(folder)) return [];
  const real = join(realpathSync(folder), "ledger.jsonl");
  if (!isAbsent(real + ".order") || !isAbsent(real + ".usage.jsonl") || rotated(real))
    deferNow("split or rotated ledger");
  if (isAbsent(real)) return [];
  if (!lstatSync(real).isFile()) deferNow("ledger is not a plain file");
  const body = readIfPresent(real, MAX_BYTES) ?? "";
  if (body.includes("\r")) deferNow("carriage return in the ledger");
  const rows: Row[] = [];
  for (const line of body.split("\n")) {
    if (pyStrip(line) === "") continue;
    // A line JSON.parse rejects (torn, NaN, BOM) throws, and the caller defers.
    const value = JSON.parse(line) as unknown;
    checkJson(line);
    if (value !== null && typeof value === "object" && !Array.isArray(value))
      rows.push(new Map(Object.entries(value)));
  }
  return rows;
}

/** `_parse_pme(effective, allow_unknown=True)` of an orchestrator row. */
function observed(value: unknown): string | undefined {
  if (typeof value !== "string" || pyStrip(value) === "") return undefined;
  if (!PRINTABLE.test(value)) return deferNow("effective text needs Python");
  const text = pyStrip(value);
  const at = text.lastIndexOf("@");
  if (at < 0 || value.includes(";")) return undefined;
  const pair = pyStrip(text.slice(0, at));
  const colon = pair.indexOf(":");
  if (colon < 0) return undefined;
  const [provider = "", model = ""] = [pair.slice(0, colon), pair.slice(colon + 1)].map(pyStrip);
  const effort = pyStrip(text.slice(at + 1)).toLowerCase();
  const known = EFFORTS.includes(effort) || effort === "unknown";
  if (provider === "" || model === "" || SPACE.test(provider) || !known) return undefined;
  return `${provider}:${model} @ ${effort}`;
}

function modelLabel(who: Row | undefined, role: string): string {
  const effective = role === "orchestrator" ? observed(who?.get("effective")) : undefined;
  if (effective !== undefined) return effective;
  if (who === undefined || !truthy(who.get("model"))) return "no select logged";
  const part = (key: string): string => str(who.get(key), "?");
  return `${part("provider")}:${part("model")} @ ${part("effort")}`;
}

function outcomeOf(done: Row | undefined): string {
  const given = done?.get("outcome");
  let outcome = truthy(given) ? str(given, "") : "open";
  const failure = done?.get("failure_class");
  if (truthy(failure)) outcome += ` (${str(failure, "")})`;
  if (done?.get("handback") === true) outcome += ", handback";
  const findings = done?.get("findings");
  if (findings !== undefined && findings !== null) {
    if (!Number.isInteger(findings)) deferNow("findings needs Python");
    outcome += `, ${Number(findings)} finding(s)`;
  }
  return outcome;
}

function selectionMarks(select: Row | undefined): string[] {
  const marks = truthy(select?.get("provisional")) ? ["provisional"] : [];
  const rule = select?.get("surface_rule");
  if (typeof rule !== "string") return marks;
  const conversation = CONVERSATION_RULES.includes(rule);
  if (conversation || rule === "bounded-work" || rule === "harness")
    marks.push(`surface ${conversation ? "conversation" : "subagent"} (${rule})`);
  return marks;
}

function historyLine(
  ref: string,
  role: string,
  run: Run,
  pending: readonly string[],
  hasReviewer: boolean,
): string {
  const { select, complete } = run;
  const findings = complete?.get("findings");
  const unlogged =
    role === "implementer" && !hasReviewer && Number.isInteger(findings) && Number(findings) > 0;
  const parts = [
    modelLabel(select ?? complete, role),
    `reviewer ${run.reviewer ?? (unlogged ? "unlogged" : "none")}`,
    outcomeOf(complete),
  ];
  parts.push(...selectionMarks(select));
  if (pending.length > 0) parts.push("pending " + pending.join(", "));
  if (role !== "implementer") parts.push(`role ${role}`);
  if (truthy(select?.get("mismatch")) || truthy(complete?.get("mismatch")))
    parts.push("effective differs");
  return `${ref}: ${parts.join("; ")}`;
}

type Runs = { runs: Map<string, [string, string, Run]>; unreferenced: number; usage: Row[] };

/** `read_ledger_refs` plus the usage rows of the same read. */
function readRefs(rows: readonly Row[], want: string): Runs {
  const found: Runs = { runs: new Map(), unreferenced: 0, usage: [] };
  for (let pos = 0; pos < rows.length; pos++) {
    const row = rows[pos] ?? new Map<string, unknown>();
    const event = row.get("event");
    if (event === "usage") {
      // Python then weighs unapproved fast tiers against the catalog and repository policy.
      if (row.has("service_tier")) deferNow("tiered usage rows need Python");
      found.usage.push(row);
    }
    // `log` never writes a select without its model, so such a ledger stays Python's.
    if (event === "select" && !truthy(row.get("model")))
      deferNow("plans or ledger present: a select without a model");
    if (typeof event === "string" && NON_ATTEMPTS.includes(event)) continue;
    const label = row.get("ref");
    if (typeof label !== "string" || pyStrip(label) === "") {
      found.unreferenced++;
      continue;
    }
    const ref = cleanRef(label);
    if (want !== "" && ref !== want) continue;
    const given = row.get("role");
    const role = typeof given === "string" && ROLES.includes(given) ? given : "implementer";
    const key = `${ref}\n${role}`;
    const run = found.runs.get(key)?.[2] ?? { pos };
    found.runs.set(key, [ref, role, run]);
    run.pos = pos;
    if (event === "select") {
      run.complete = undefined;
      run.reviewer = undefined;
      run.select = row;
    }
    if (event === "complete") run.complete = row;
    const reviewer = row.get("reviewer");
    if (truthy(reviewer)) run.reviewer = str(reviewer, "");
  }
  return found;
}

function closingLine(
  shown: ReadonlySet<string>,
  pending: ReadonlyMap<string, string[]>,
  unreferenced: number,
): string {
  const waiting = [...shown].reduce((sum, ref) => sum + (pending.get(ref)?.length ?? 0), 0);
  const tail = `ok: ${shown.size} ref(s); ${waiting} pending follow-up(s)`;
  if (unreferenced === 0) return tail;
  const entries = unreferenced === 1 ? "y has" : "ies have";
  return `${tail}; ${unreferenced} ledger entr${entries} no ref (log with --ref to track them)`;
}

/** The listing `orch.py history` prints, and its exit code. */
export function listHistory(
  assets: HistoryAssets,
  query: HistoryQuery,
): { code: number; lines: string[] } {
  const { want, last, role, full } = query;
  const { runs, unreferenced, usage } = readRefs(rowsOf(assets.folder), want);
  const pending = new Map<string, string[]>();
  for (const { ref, kind } of assets.followups)
    pending.set(ref, [...(pending.get(ref) ?? []), kind]);
  let keys = [...runs.values()].sort((a, b) => b[2].pos - a[2].pos);
  if (role !== "") keys = keys.filter((key) => key[1] === role);
  if (last !== null) {
    const keep = [...new Set(keys.map((key) => key[0]))].slice(0, last);
    keys = keys.filter((key) => keep.includes(key[0]));
  }
  const shown = new Set<string>();
  const lines = keys.map(([ref, part, run]) => {
    const fus = shown.has(ref) ? [] : (pending.get(ref) ?? []);
    shown.add(ref);
    return historyLine(ref, part, run, fus, runs.has(`${ref}\nreviewer`));
  });
  const logged = new Set([...runs.values()].map((key) => key[0]));
  if (last === null && role === "")
    for (const ref of [...pending.keys()].sort()) {
      if (logged.has(ref) || (want !== "" && ref !== want)) continue;
      shown.add(ref);
      lines.push(`${ref}: no ledger entry; pending ${(pending.get(ref) ?? []).join(", ")}`);
    }
  const matching = usage.filter((row) => {
    const label = row.get("ref");
    const mine = role === "" || row.get("role") === role;
    return mine && typeof label === "string" && cleanRef(label) === want;
  });
  if (want !== "" && lines.length === 0 && (matching.length === 0 || last === 0))
    return {
      code: 1,
      lines: [
        `error: no ledger entry or follow-up for ref ${want}`,
        "error: 1 problem(s); action: rerun history without --ref to list the refs",
      ],
    };
  const out =
    full || lines.length <= 10
      ? lines
      : [...lines.slice(0, 10), `… ${lines.length - 10} more (rerun with --full)`];
  out.push(closingLine(shown, pending, want === "" ? unreferenced : 0));
  if (!out.every((line) => line.isWellFormed())) deferNow("lone surrogate");
  return { code: 0, lines: out };
}
