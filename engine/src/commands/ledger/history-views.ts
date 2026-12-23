// The default `history` listing over one plain ledger file (`_history_report`, `read_ledger_refs`
// and `history_line` in orch_ledger_reports.py and orch_ledger.py). Read only. Anything Python
// could answer differently defers.
import { strip as pyStrip } from "../../core/yaml.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { cleanRef } from "../../projection/clean-ref.ts";
import { deferNow } from "../shared/result.ts";
import type { HistoryAssets } from "./history-assets.ts";
import { rowsOf, type Row } from "./history-rows.ts";

const EFFORTS = "none low medium high xhigh max ultra unknown".split(" ");
/** `NON_ATTEMPT_EVENTS`: rows that are not attempts. */
const NON_ATTEMPTS = (
  "gate usage quota-sample runtime-evidence capacity identity-correction stalled-tick board-nudge " +
  "escalate friction retro retro-upstream dispatch select-receipt select-floor dispatch-check " +
  "dispatch-exempt dispatch-hold instance-hold filing review-round review-cap merge-review-chain " +
  "self-review report implementation revert"
).split(" ");
const PRINTABLE = pythonRegex(String.raw`^[\x20-\x7e]*\Z`);
const SPACE = pythonRegex(String.raw`\s`);
const ROLES = ["implementer", "reviewer", "orchestrator", "unknown"];
/** `CONVERSATION_RULES` in orch_gate_policy.py. */
const CONVERSATION_RULES = ["owner-steers", "other-repo", "stacked", "phases", "children", "hours"];
type Run = {
  pos: number;
  select?: Row | undefined;
  complete?: Row | undefined;
  reviewer?: string | undefined;
};
export type HistoryQuery = { want: string; last: number | null; role: string; full: boolean };

/** Python falsiness of a JSON value; a float (boxed by `parseJson`) is Python's. */
function truthy(value: unknown): boolean {
  if (value === undefined || value === null || value === false || value === 0 || value === "")
    return false;
  if (typeof value !== "object") return true;
  return "\0float" in value ? deferNow("float needs Python") : Object.keys(value).length > 0;
}

const str = (value: unknown, fallback: string): string => {
  if (value === undefined) return fallback;
  return typeof value === "string" ? value : deferNow("value needs Python's str()");
};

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
  const provider = pyStrip(pair.slice(0, colon));
  const model = pyStrip(pair.slice(colon + 1));
  const effort = pyStrip(text.slice(at + 1)).toLowerCase();
  if (provider === "" || model === "" || SPACE.test(provider) || !EFFORTS.includes(effort))
    return undefined;
  return `${provider}:${model} @ ${effort}`;
}

function modelLabel(who: Row | undefined, role: string): string {
  const effective = role === "orchestrator" ? observed(who?.effective) : undefined;
  if (effective !== undefined) return effective;
  if (who === undefined || !truthy(who.model)) return "no select logged";
  return `${str(who.provider, "?")}:${str(who.model, "?")} @ ${str(who.effort, "?")}`;
}

function outcomeOf(done: Row | undefined): string {
  let outcome = truthy(done?.outcome) ? str(done?.outcome, "") : "open";
  if (truthy(done?.failure_class)) outcome += ` (${str(done?.failure_class, "")})`;
  if (done?.handback === true) outcome += ", handback";
  const findings = done?.findings;
  if (findings !== undefined && findings !== null) {
    if (!Number.isSafeInteger(findings)) deferNow("findings needs Python");
    outcome += `, ${Number(findings)} finding(s)`;
  }
  return outcome;
}

function selectionMarks(select: Row | undefined): string[] {
  const marks = truthy(select?.provisional) ? ["provisional"] : [];
  const rule = select?.surface_rule;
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
  const findings = complete?.findings;
  const unlogged =
    role === "implementer" && !hasReviewer && Number.isInteger(findings) && Number(findings) > 0;
  const parts = [
    modelLabel(select ?? complete, role),
    `reviewer ${run.reviewer ?? (unlogged ? "unlogged" : "none")}`,
    outcomeOf(complete),
    ...selectionMarks(select),
  ];
  if (pending.length > 0) parts.push("pending " + pending.join(", "));
  if (role !== "implementer") parts.push(`role ${role}`);
  if (truthy(select?.mismatch) || truthy(complete?.mismatch)) parts.push("effective differs");
  return `${ref}: ${parts.join("; ")}`;
}

type Runs = { runs: Map<string, [string, string, Run]>; unreferenced: number; usage: Row[] };

/** `read_ledger_refs` plus the usage rows of the same read. */
function readRefs(rows: readonly Row[], want: string): Runs {
  const found: Runs = { runs: new Map(), unreferenced: 0, usage: [] };
  for (const [pos, row] of rows.entries()) {
    const { event } = row;
    if (event === "usage") {
      // Python then weighs unapproved fast tiers against the catalog and repository policy.
      if (row.service_tier !== undefined) deferNow("tiered usage rows need Python");
      found.usage.push(row);
    }
    // `log` never writes a select without its model, so such a ledger stays Python's.
    if (event === "select" && !truthy(row.model)) deferNow("select row without a model");
    if (typeof event === "string" && NON_ATTEMPTS.includes(event)) continue;
    if (typeof row.ref !== "string" || pyStrip(row.ref) === "") {
      found.unreferenced++;
      continue;
    }
    const ref = cleanRef(row.ref) ?? "item";
    if (want !== "" && ref !== want) continue;
    const role =
      typeof row.role === "string" && ROLES.includes(row.role) ? row.role : "implementer";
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
    if (truthy(row.reviewer)) run.reviewer = str(row.reviewer, "");
  }
  return found;
}

function closingLine(shown: number, waiting: number, unreferenced: number): string {
  const tail = `ok: ${shown} ref(s); ${waiting} pending follow-up(s)`;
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
    const own = shown.has(ref) ? [] : (pending.get(ref) ?? []);
    shown.add(ref);
    return historyLine(ref, part, run, own, runs.has(`${ref}\nreviewer`));
  });
  const logged = new Set([...runs.values()].map((key) => key[0]));
  if (last === null && role === "")
    for (const ref of [...pending.keys()].sort()) {
      if (logged.has(ref) || (want !== "" && ref !== want)) continue;
      shown.add(ref);
      lines.push(`${ref}: no ledger entry; pending ${(pending.get(ref) ?? []).join(", ")}`);
    }
  const used = usage.some(
    (row) =>
      (role === "" || row.role === role) &&
      typeof row.ref === "string" &&
      cleanRef(row.ref) === want,
  );
  if (want !== "" && lines.length === 0 && (!used || last === 0))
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
  const waiting = [...shown].reduce((sum, ref) => sum + (pending.get(ref)?.length ?? 0), 0);
  out.push(closingLine(shown.size, waiting, want === "" ? unreferenced : 0));
  if (!out.every((line) => line.isWellFormed())) deferNow("lone surrogate");
  return { code: 0, lines: out };
}
