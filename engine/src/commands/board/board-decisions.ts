// `orch_decisions.py` as the board reads it: `_decision_rows`, `_decision_matches`,
// and `_known_answer`.
import { createHash } from "node:crypto";

import { pythonRegex } from "../../parity/regex.ts";
import { forgeMatches } from "../../plan-catalog/pauses.ts";
import { trimNoBom } from "../../plan-catalog/queries.ts";
import { printableText } from "../landing/forge/forge-text.ts";
import { deferNow } from "../selection/types.ts";
import { BATCH, NONFINITE, seconds, type Plan, type Row } from "./board-plans.ts";
import { dump, isMap, type Json } from "./listing.ts";

export { withProposal, type Proposal } from "./board-proposal.ts";

const SURROGATE = pythonRegex(String.raw`\p{Cs}`, "u");

export type Peer = { plan: Plan; row: Row };
/** Ref key → the rows that carry it, by location, in the order Python indexes them. */
type Index = Map<string, Map<string, Peer>>;
export type Answer = { text: string; key: string };
type Known = { answer?: Answer; earlier?: string };
type Decision = Json & { at: string; text: string; question?: string };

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

/** A cell as `json.loads` reads it; undefined where it raises. */
function load(cell: string): unknown {
  try {
    return JSON.parse(cell);
  } catch {
    return NONFINITE.test(cell) ? deferNow("decision cell needs Python") : undefined;
  }
}

const printable = (value: unknown): boolean =>
  typeof value === "string" && printableText(value, false);

function isDecision(entry: unknown): entry is Decision {
  if (!isMap(entry) || !printable(entry.at) || !printable(entry.text)) return false;
  if (Object.hasOwn(entry, "question") && !printable(entry.question)) return false;
  const source = Object.hasOwn(entry, "source") ? entry.source : null;
  return source === null || printable(source);
}

/** `_item_decisions`; undefined where Python raises `ValueError`. */
export function itemDecisions(row: Row): Decision[] | undefined {
  if (row.decisions === "") return [];
  const read = load(row.decisions);
  return Array.isArray(read) && read.every(isDecision) ? read : undefined;
}

const INDEXLIKE = pythonRegex(String.raw`^(0|[1-9][0-9]*)\Z`);

/** `_decision_id`: the digest of `json.dumps` with sorted keys, for flat entries. */
function decisionId(id: string, decision: Decision): string {
  const entries = Object.entries(decision).sort(([a], [b]) =>
    Buffer.compare(Buffer.from(a), Buffer.from(b)),
  );
  const flat = entries.every(
    ([key, value]) =>
      (value === null || typeof value === "boolean" || typeof value === "string") &&
      !SURROGATE.test(key + String(value)) &&
      // An object lists an index-like key first, out of the sorted order.
      !INDEXLIKE.test(key),
  );
  if (!flat) deferNow("decision entry needs Python");
  const payload = dump([id, Object.fromEntries(entries)]);
  return createHash("sha256").update(payload, "utf8").digest("hex");
}

function rejected(row: Row): Set<string> | undefined {
  const read = load(row.rejected === "" ? "[]" : row.rejected);
  if (!Array.isArray(read)) return undefined;
  const keys = new Set<string>();
  for (const entry of read) {
    if (typeof entry !== "string") return undefined;
    keys.add(entry);
  }
  return keys;
}

/** `_known_answer`: the one newest answer to this row's own question, or the day of an earlier one. */
export function knownAnswer(row: Row, matches: readonly Peer[]): Known {
  const refused = rejected(row);
  if (refused === undefined) return {};
  const asked = seconds(row.asked);
  let newest = -Infinity;
  let fresh: Answer[] = [];
  let earlier: { at: number; day: string } | undefined;
  for (const candidate of [row, ...matches.map((peer) => peer.row)])
    for (const decision of itemDecisions(candidate) ?? []) {
      const key = decisionId(candidate.id, decision);
      const at = refused.has(key) ? undefined : seconds(decision.at);
      if (at === undefined) continue;
      const same = row.decision !== null && decision.question === row.decision;
      if (candidate.id === row.id && same && (asked === undefined || at >= asked)) {
        if (at > newest) [newest, fresh] = [at, []];
        if (at === newest) fresh.push({ text: decision.text, key });
      } else if (at > (earlier?.at ?? -Infinity)) earlier = { at, day: decision.at.slice(0, 10) };
    }
  const [answer] = fresh;
  if (answer !== undefined && fresh.every((other) => other.text === answer.text)) return { answer };
  return earlier === undefined ? {} : { earlier: earlier.day };
}
