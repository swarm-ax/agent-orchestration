// `orch_decisions.py` as the board reads it: `_decision_rows`, `_decision_matches`,
// and `_known_answer`.
import { createHash } from "node:crypto";

import { forgeMatches } from "../../plan-catalog/pauses.ts";
import { trimNoBom } from "../../plan-catalog/queries.ts";
import { JsonDecodeError } from "../landing/forge/errors.ts";
import { printableText } from "../landing/forge/forge-text.ts";
import {
  isDict,
  isList,
  PyFloat,
  PyInt,
  pyJsonLoads,
  type PyJson,
  type PyObject,
} from "../landing/forge/py-json.ts";
import { deferNow } from "../selection/types.ts";
import { localDay } from "./board-plan-time.ts";
import { BATCH, seconds, type Plan, type Row } from "./board-plans.ts";

export { withProposal, type Proposal } from "./board-proposal.ts";

export type Peer = { plan: Plan; row: Row };
/** Ref key → the rows that carry it, by location, in the order Python indexes them. */
type Index = Map<string, Map<string, Peer>>;
export type Answer = { text: string; key: string };
type Known = { answer?: Answer; earlier?: string };
export type DecisionRow = {
  id: string;
  asked: string;
  decision: string | null;
  decisions: string;
  rejected: string;
};
type Decision = { at: string; text: string; question: string | undefined; raw: PyObject };

/** `_decision_keys`: the forge refs of a cell, else its whole text. */
function keysOf(cell: string, repo: string | null): string[] {
  const raw = trimNoBom(cell);
  if (raw === "") return [];
  const hits = forgeMatches(raw).hits;
  if (hits.length === 0) return ["text " + raw];
  const refs = new Map<string, [string, number]>();
  for (const { m } of hits) {
    const [, url, name, head = "", tail] = m;
    const found = (url ?? name)?.toLowerCase() ?? repo;
    // `_forge_repo`: a repository named `.` or `..` is none.
    if (found === null || found.endsWith("/.") || found.endsWith("/..")) continue;
    if (head.length > 10 || (tail ?? head).length > 10) continue;
    const [first, last] = [Number(head), Number(tail ?? head)];
    if (first <= 0 || first > last || last >= 2 ** 31 || last - first >= BATCH) continue;
    for (let n = first; n <= last; n++) refs.set(`ref ${found}#${n}`, [found, n]);
  }
  const order = ([, a]: [string, [string, number]], [, b]: [string, [string, number]]) =>
    a[0] === b[0] ? a[1] - b[1] : a[0] < b[0] ? -1 : 1;
  return [...refs].sort(order).map(([key]) => key);
}

/** `_decision_rows` over `plans`, given in the order Python reads them. */
export function decisionIndex(plans: readonly Plan[]): Index {
  const index: Index = new Map();
  for (const plan of plans) {
    const rows = plan.rows ?? [];
    const ids = new Map<string, number>();
    for (const row of rows) ids.set(row.id, (ids.get(row.id) ?? 0) + 1);
    for (const [at, row] of rows.entries()) {
      if (ids.get(row.id) !== 1) continue;
      for (const key of keysOf(row.ref, plan.repo)) {
        const found = index.get(key) ?? new Map<string, Peer>();
        index.set(key, found.set(`${at} ${plan.slug}`, { plan, row }));
      }
    }
  }
  return index;
}

/** `_decision_matches`: the other rows that share a ref key with this one. */
export function decisionMatches(
  index: Index,
  plan: Plan,
  row: Row,
  realOf: (plan: Plan) => string = (p) => p.slug,
): Peer[] {
  const matches = new Map<string, Peer>();
  const here = realOf(plan);
  for (const key of keysOf(row.ref, plan.repo))
    index.get(key)?.forEach((peer, location) => {
      if (realOf(peer.plan) !== here || peer.row.id !== row.id) matches.set(location, peer);
    });
  return [...matches.values()];
}

/** A cell as `json.loads` reads it (preserving ints vs floats and dict order); undefined where it raises. */
function load(cell: string): PyJson | undefined {
  try {
    return pyJsonLoads(cell, false, true);
  } catch (error) {
    if (error instanceof JsonDecodeError) return undefined;
    throw error;
  }
}

const printable = (value: unknown): value is string =>
  typeof value === "string" && printableText(value, false);

function parseDecision(entry: PyJson): Decision | undefined {
  if (!isDict(entry)) return undefined;
  const at = entry.get("at");
  const text = entry.get("text");
  if (!printable(at) || !printable(text)) return undefined;
  const hasQuestion = entry.has("question");
  const question = hasQuestion ? entry.get("question") : undefined;
  if (hasQuestion && !printable(question)) return undefined;
  const source = entry.has("source") ? entry.get("source") : null;
  if (source !== null && !printable(source)) return undefined;
  return { at, text, question: hasQuestion ? (question as string) : undefined, raw: entry };
}

/** `_item_decisions`; undefined where Python raises `ValueError`. */
export function itemDecisions(row: Row): Decision[] | undefined {
  return readDecisions(row.decisions);
}

function readDecisions(raw: string): Decision[] | undefined {
  if (raw === "") return [];
  const read = load(raw);
  if (!isList(read)) return undefined;
  const out: Decision[] = [];
  for (const entry of read) {
    const parsed = parseDecision(entry);
    if (parsed === undefined) return undefined;
    out.push(parsed);
  }
  return out;
}

const byCodePoint = (a: string, b: string): number =>
  Buffer.compare(Buffer.from(a), Buffer.from(b));

export function hasLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i++;
      else return true;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function pyJsonString(text: string): string {
  if (hasLoneSurrogate(text)) deferNow("decision entry needs Python");
  return JSON.stringify(text);
}

/** `json.dumps(value, sort_keys=True, ensure_ascii=False)` with Python's default separators. */
function pyJsonSorted(value: PyJson): string {
  if (value === null || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number") return String(value);
  if (value instanceof PyFloat && !Number.isFinite(value.value)) return String(value.value);
  if (value instanceof PyInt || value instanceof PyFloat) return value.toString();
  if (typeof value === "string") return pyJsonString(value);
  if (isList(value)) return `[${value.map(pyJsonSorted).join(", ")}]`;
  const keys = Array.from(value.keys()).sort(byCodePoint);
  const parts = keys.map((key) => `${pyJsonString(key)}: ${pyJsonSorted(value.get(key) ?? null)}`);
  return `{${parts.join(", ")}}`;
}

/** _board_item_json suppresses invalid cells and omits empty histories. Keep the
 * original dicts so optional fields, extra metadata and insertion order survive. */
export function decisionHistory(row: Row): PyObject[] {
  const history = (itemDecisions(row) ?? []).map((entry) => entry.raw);
  // Only escaped Unicode can introduce a lone surrogate in an otherwise UTF-8 plan.
  if (row.decisions.includes("\\u")) for (const entry of history) pyJsonSorted(entry);
  return history;
}

/** `_decision_id`: the SHA-256 digest of `json.dumps([id, decision], sort_keys=True, ensure_ascii=False)`. */
function decisionId(id: string, decision: Decision): string {
  const payload = pyJsonSorted([id, decision.raw]);
  return createHash("sha256").update(payload, "utf8").digest("hex");
}

function rejectedKeys(row: DecisionRow): Set<string> | undefined {
  const read = load(row.rejected === "" ? "[]" : row.rejected);
  if (!isList(read)) return undefined;
  const keys = new Set<string>();
  for (const entry of read) {
    if (typeof entry !== "string") return undefined;
    keys.add(entry);
  }
  return keys;
}

/** `_known_answer`: the one newest answer to this row's own question, or the day of an earlier one. */
export function knownAnswer(row: Row, matches: readonly Peer[]): Known {
  const project = ({ id, asked, decision, decisions, rejected }: Row): DecisionRow => ({
    id,
    asked,
    decision,
    decisions,
    rejected,
  });
  const { answer, earlier } = resolveAnswer(
    project(row),
    matches.map((peer) => project(peer.row)),
  );
  if (answer !== undefined) return { answer };
  return earlier === undefined ? {} : { earlier };
}

/** Source positions count the target itself first, then peers in decision-key order. */
export function resolveAnswer(
  row: DecisionRow,
  matches: readonly DecisionRow[],
): Known & { source?: number } {
  const refused = rejectedKeys(row);
  if (refused === undefined) return {};
  const asked = seconds(row.asked);
  let newest = -Infinity;
  let fresh: (Answer & { source: number })[] = [];
  let earlier: { at: number; day: string } | undefined;
  for (const [source, candidate] of [row, ...matches].entries())
    for (const decision of readDecisions(candidate.decisions) ?? []) {
      const key = decisionId(candidate.id, decision);
      const at = refused.has(key) ? undefined : seconds(decision.at);
      if (at === undefined) continue;
      const same = row.decision !== null && decision.question === row.decision;
      if (candidate.id === row.id && same && (asked === undefined || at >= asked)) {
        if (at > newest) [newest, fresh] = [at, []];
        if (at === newest) fresh.push({ text: decision.text, key, source });
      } else if (at > (earlier?.at ?? -Infinity)) earlier = { at, day: localDay(decision.at) };
    }
  const [answer] = fresh;
  if (answer !== undefined && fresh.every((other) => other.text === answer.text))
    return { answer: { text: answer.text, key: answer.key }, source: answer.source };
  return earlier === undefined ? {} : { earlier: earlier.day };
}
