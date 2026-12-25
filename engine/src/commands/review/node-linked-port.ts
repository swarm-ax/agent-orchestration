// #617 B7a P5: linked-issue ledger reader via ref_identity/repo_aliases and linked --resolves.
import * as land from "../landing/entry.ts";
import { PyValueError } from "../landing/forge/errors.ts";
import * as rev from "./entry.ts";
import { ledgerRefKey } from "./ledger-fields.ts";
import { Defer } from "./report-text.ts";

export type LinkedReadInput = Readonly<{
  path: string;
  repo: string;
  prRef: string;
  linkedIssues: readonly string[];
  aliases: land.Aliases;
  names?: ReadonlySet<string> | undefined;
  strict?: boolean | undefined;
}>;
export type LinkedReadResult = Readonly<{
  pr: readonly rev.Recorded[];
  issues: readonly rev.Recorded[];
}>;
export type LinkedValidateInput = Readonly<{
  turn: Pick<rev.Recorded, "ref" | "row">;
  runs: readonly string[];
  linked: LinkedReadResult;
  options: rev.ReviewOptions;
  retry: rev.Retry;
}>;
type PosRef = rev.Positioned<readonly [number, string]>;
const PR_ROUTES = ["pull", "pulls", "merge_requests"];
const str = (v: unknown) => (typeof v === "string" && v !== "" ? v : undefined);

function forgeKey(id: rev.Row): string | undefined {
  const [item, auth, p] = [str(id.item_id), str(id.authority), str(id.path)];
  const repo = auth !== undefined && p !== undefined ? `${auth}/${p}` : str(id.repo);
  if (item === undefined || repo === undefined) return undefined;
  const [rt, norm] = [str(id.route)?.toLowerCase(), land.policyForgeRepo(repo, "443")];
  return rt !== undefined && PR_ROUTES.includes(rt) && !norm.startsWith("github.com/")
    ? undefined
    : `${norm}#${item}`;
}

function matchIssue(
  r: rev.Row,
  keys: ReadonlyMap<string, string>,
  repos: ReadonlySet<string>,
  al: land.Aliases,
): string | undefined {
  const id = rev.isMap(r.ref_identity) ? r.ref_identity : undefined;
  if (id?.kind === "local") {
    const [ns, loc] = [str(id.namespace), ledgerRefKey(id.local_id)];
    return (ns === undefined || repos.has(land.aliasRepo(ns, al) ?? ns)) && loc !== null
      ? keys.get(`local:${loc}`)
      : undefined;
  }
  const fk = id !== undefined ? forgeKey(id) : undefined;
  if (fk !== undefined && keys.has(fk)) return keys.get(fk);
  const ref = str(r.ref);
  const parsed = ref !== undefined ? land.parseForgeItem(ref) : undefined;
  if (parsed !== undefined) return keys.get(land.policyKey(parsed));
  const loc = id === undefined && ref !== undefined ? ledgerRefKey(ref) : null;
  return loc !== null ? keys.get(`local:${loc}`) : undefined;
}

function dedup(matched: readonly PosRef[]): rev.Recorded[] {
  const byKey = new Map<string, rev.Recorded>();
  for (const [[pos, ref], row] of rev.historical(matched, { evidence: rev.roundEvidence })) {
    if (Object.hasOwn(row, "_adjudications"))
      throw new PyValueError(
        "remove injected dispositions from the raw review ledger and rerun land-check",
      );
    if (rev.truthy(row.adjudication_ids))
      throw new Defer("adjudicated rounds need the adjudication history");
    const k = `${ref}\0${rev.runKey(row.run_id) ?? String(pos)}`;
    byKey.set(k, { at: byKey.get(k)?.at ?? pos, ref, row });
  }
  return [...byKey.values()].sort((a, b) => a.at - b.at);
}

/** Reads PR and linked-issue review-round rows via `ref_identity` and `repo_aliases`. */
export function readLinkedIssueRows(i: LinkedReadInput): LinkedReadResult {
  const [al, repos, keys] = [i.aliases, new Set<string>(), new Map<string, string>()];
  const addRepo = (n: string) => repos.add(n).add(land.aliasRepo(n, al) ?? n);
  addRepo(i.repo);
  if (i.names !== undefined) for (const n of i.names) addRepo(n);
  for (const raw of i.linkedIssues) {
    const it = land.parseForgeItem(raw);
    const loc = it === undefined ? ledgerRefKey(raw) : null;
    const k = it !== undefined ? land.policyKey(it) : loc !== null ? `local:${loc}` : null;
    if (k !== null) keys.set(k, raw);
  }
  const [pr, iss]: [PosRef[], PosRef[]] = [[], []];
  const ev = { events: ["review-round"], strict: i.strict ?? true };
  for (const [pos, raw] of rev.reviewEntries(i.path, ev)) {
    const row = rev.reviewRow(raw);
    const id = rev.isMap(row.ref_identity) ? row.ref_identity : undefined;
    const rawR = str(row.repo) ?? (id !== undefined ? str(id.namespace) : undefined);
    const alR = land.aliasRepo(rawR, al);
    if (alR === null || !repos.has(alR)) continue;
    if (row.ref === i.prRef) pr.push([[pos, i.prRef], row]);
    const t = keys.size > 0 ? matchIssue(row, keys, repos, al) : undefined;
    if (t !== undefined && t !== i.prRef) iss.push([[pos, t], row]);
  }
  return { pr: dedup(pr), issues: dedup(iss) };
}

/** Validates `--resolves` across PR and linked-issue rounds, deferring cross-range/delta git checks. */
export function validateLinkedResolutions(i: LinkedValidateInput): string | undefined {
  if (i.runs.length === 0) return undefined;
  return rev.linkedResolutions(i.turn, i.runs, i.linked, i.options, i.retry, (pairs) => {
    const ok = (rn: number, p: rev.Row) =>
      ["clean", "nonblocking"].includes(rev.reviewOutcome(p, rn, i.options));
    if (rev.truthy(i.turn.row.delta_from) && pairs.some(([rn, p]) => !ok(rn, p)))
      throw new Defer("delta resolution verification requires git checks");
    if (pairs.some(([, p]) => p.base !== i.turn.row.base || p.head !== i.turn.row.head))
      throw new Defer("cross-range resolution verification requires git checks");
    return undefined;
  });
}
