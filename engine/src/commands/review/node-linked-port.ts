// #617 B7a P5: linked-issue ledger reader via ref_identity/repo_aliases and linked --resolves.
import * as land from "../landing/entry.ts";
import { PyValueError } from "../landing/forge/errors.ts";
import { ledgerRefKey } from "./ledger-fields.ts";
import * as rev from "./node-round-adapters.ts";
import { Defer } from "./report-text.ts";

export interface LinkedReadInput {
  readonly path: string;
  readonly repo: string;
  readonly prRef: string;
  readonly linkedIssues: readonly string[];
  readonly aliases: land.Aliases;
  readonly names?: ReadonlySet<string> | undefined;
  readonly strict?: boolean | undefined;
}
export interface LinkedReadResult {
  readonly pr: readonly rev.Recorded[];
  readonly issues: readonly rev.Recorded[];
}
export interface LinkedValidateInput {
  readonly turn: Pick<rev.Recorded, "ref" | "row">;
  readonly runs: readonly string[];
  readonly linked: LinkedReadResult;
  readonly options: rev.ReviewOptions;
  readonly retry: rev.Retry;
}
type PosRef = rev.Positioned<readonly [number, string]>;
type StrMap = ReadonlyMap<string, string>;
type StrSet = ReadonlySet<string>;
const PR_RT = ["pull", "pulls", "merge_requests"];
const BAD_ADJ = "remove injected dispositions from the raw review ledger and rerun land-check";
const str = (v: unknown) => (typeof v === "string" && v !== "" ? v : undefined);

function forgeKey(id: rev.Row): string | undefined {
  const [item, auth, p] = [str(id.item_id), str(id.authority), str(id.path)];
  const repo = auth !== undefined && p !== undefined ? `${auth}/${p}` : str(id.repo);
  if (item === undefined || repo === undefined) return undefined;
  const [rt, norm] = [str(id.route)?.toLowerCase(), land.policyForgeRepo(repo, "443")];
  const pr = rt !== undefined && PR_RT.includes(rt) && !norm.startsWith("github.com/");
  return pr ? undefined : `${norm}#${item}`;
}

function matchIssue(r: rev.Row, ks: StrMap, rs: StrSet, al: land.Aliases): string | undefined {
  const id = rev.isMap(r.ref_identity) ? r.ref_identity : undefined;
  if (id?.kind === "local") {
    const [ns, loc] = [str(id.namespace), ledgerRefKey(id.local_id)];
    const ok = ns === undefined || rs.has(land.aliasRepo(ns, al) ?? ns);
    return ok && loc !== null ? ks.get(`local:${loc}`) : undefined;
  }
  const fk = id !== undefined ? forgeKey(id) : undefined;
  if (fk !== undefined && ks.has(fk)) return ks.get(fk);
  const ref = str(r.ref);
  const parsed = ref !== undefined ? land.parseForgeItem(ref) : undefined;
  if (parsed !== undefined) return ks.get(land.policyKey(parsed));
  const loc = id === undefined && ref !== undefined ? ledgerRefKey(ref) : null;
  return loc !== null ? ks.get(`local:${loc}`) : undefined;
}

function dedup(matched: readonly PosRef[]): rev.Recorded[] {
  const byKey = new Map<string, rev.Recorded>();
  for (const [[pos, ref], row] of rev.historical(matched, { evidence: rev.roundEvidence })) {
    if (Object.hasOwn(row, "_adjudications")) throw new PyValueError(BAD_ADJ);
    if (rev.truthy(row.adjudication_ids)) throw new Defer("adjudicated rounds need history");
    const k = `${ref}\0${rev.runKey(row.run_id) ?? String(pos)}`;
    const prev = byKey.get(k);
    const at: number = prev !== undefined ? prev.at : pos;
    const entry: rev.Recorded = { at, ref, row };
    byKey.set(k, entry);
  }
  return [...byKey.values()].sort((a, b) => a.at - b.at);
}

/** Reads PR and linked-issue review-round rows via `ref_identity` and `repo_aliases`. */
export function readLinkedIssueRows(i: LinkedReadInput): LinkedReadResult {
  const [al, rs, ks] = [i.aliases, new Set<string>(), new Map<string, string>()];
  const add = (n: string) => rs.add(n).add(land.aliasRepo(n, al) ?? n);
  add(i.repo);
  if (i.names !== undefined) for (const n of i.names) add(n);
  for (const raw of i.linkedIssues) {
    const it = land.parseForgeItem(raw);
    const loc = it === undefined ? ledgerRefKey(raw) : null;
    const k = it !== undefined ? land.policyKey(it) : loc !== null ? `local:${loc}` : null;
    if (k !== null) ks.set(k, raw);
  }
  const [pr, iss]: [PosRef[], PosRef[]] = [[], []];
  const ev = { events: ["review-round"], strict: i.strict ?? true };
  for (const [pos, raw] of rev.reviewEntries(i.path, ev)) {
    const row = rev.reviewRow(raw);
    const id = rev.isMap(row.ref_identity) ? row.ref_identity : undefined;
    const rawR = str(row.repo) ?? (id !== undefined ? str(id.namespace) : undefined);
    const alR = land.aliasRepo(rawR, al);
    if (alR === null || !rs.has(alR)) continue;
    if (row.ref === i.prRef) pr.push([[pos, i.prRef], row]);
    const t = ks.size > 0 ? matchIssue(row, ks, rs, al) : undefined;
    if (t !== undefined && t !== i.prRef) iss.push([[pos, t], row]);
  }
  return { pr: dedup(pr), issues: dedup(iss) };
}

/** Validates `--resolves` across PR and linked-issue rounds at the turn's original `at` position. */
export function validateLinkedResolutions(i: LinkedValidateInput): string | undefined {
  const { turn: t, runs: rs, linked: l, options: o, retry: ry } = i;
  if (["scope", "old_base", "old_head"].some((k) => Object.hasOwn(t.row, k)))
    throw new Defer("range-diff evidence verification is not ported");
  if (rs.length === 0) return undefined;
  const all = rev.linkedRows(l.pr, l.issues);
  const idx = all.findIndex((r) => r.ref === t.ref && rev.sameRun(r.row.run_id, t.row.run_id));
  if ((idx < 0 ? all : all.slice(0, idx)).some((r) => r.row.scope === "merge-resolution"))
    throw new Defer("merge-resolution resolution history is not ported");
  const rng = (pairs: readonly (readonly [number, rev.Row])[]) => {
    const ok = (rn: number, p: rev.Row) =>
      ["clean", "nonblocking"].includes(rev.reviewOutcome(p, rn, o));
    if (rev.truthy(t.row.delta_from) && pairs.some(([rn, p]) => !ok(rn, p)))
      throw new Defer("delta resolution verification requires git checks");
    if (pairs.some(([, p]) => p.base !== t.row.base || p.head !== t.row.head))
      throw new Defer("cross-range resolution verification requires git checks");
    return undefined;
  };
  if (idx < 0) return rev.linkedResolutions(t, rs, l, o, ry, rng);
  const [own, seen] = [new Set(l.pr), new Map<string, string>()];
  const rounds = all.map((r, j) => (j === idx ? { ...r, row: t.row } : r));
  for (const { ref, row } of rounds) {
    const k = rev.runKey(row.run_id);
    if (k !== undefined && (seen.get(k) ?? ref) !== ref) throw new Defer("run under two refs");
    if (k !== undefined) seen.set(k, ref);
  }
  const up = rounds.slice(0, idx + 1);
  const cts = rev.refRounds(
    up.map((r) => r.row),
    up.map((r) => r.ref),
    { ...o },
  );
  const rows = all.map((r) => (own.has(r) && r.ref !== t.ref ? {} : r.row));
  const c = rev.checkResolutions(t.row, idx + 1, o, rs, rows, ry, cts);
  return c.kind === "invalid" ? c.message : rng(c.resolutions);
}
