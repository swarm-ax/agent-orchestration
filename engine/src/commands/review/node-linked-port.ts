// #617 B7a P5: linked-issue ledger reader via ref_identity/repo_aliases and linked --resolves.
import * as land from "../landing/entry.ts";
import { strict } from "../landing/version-observation.ts";
import { ledgerRefKey } from "./ledger-fields.ts";
import { validateMergeEvidence, type MergeEvidenceContext } from "./merge-evidence.ts";
import * as rev from "./node-round-adapters.ts";
import * as h from "./node-round-helpers.ts";
import { EvidenceError, hasRangeDiff } from "./range-delta-git.ts";
import { emptyDeltaAction, validateResolutionRanges, type PairCtx } from "./range-diff-git.ts";
import { validateRangeEvidence, type RangeEvidenceContext } from "./range-evidence.ts";
import { resolutionTarget } from "./resolutions.ts";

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
export type LinkedEvidence = {
  readonly pair?: PairCtx | undefined;
  readonly range?: RangeEvidenceContext | undefined;
  readonly merge?: MergeEvidenceContext | undefined;
};
export interface LinkedValidateInput extends LinkedEvidence {
  readonly turn: Pick<rev.Recorded, "ref" | "row">;
  readonly runs: readonly string[];
  readonly linked: LinkedReadResult;
  readonly options: rev.ReviewOptions;
  readonly retry: rev.Retry;
}
interface LinkedEvidenceBuildInput {
  readonly a: rev.Row;
  readonly root: string;
  readonly env: h.Env;
  readonly inp: rev.RecordInput;
  readonly eff: rev.Row;
  readonly turn: {
    readonly implementers: ReadonlySet<string>;
    readonly requested?: readonly [unknown, unknown] | undefined;
  };
  readonly names: ReadonlySet<string>;
  readonly assets: rev.RoundAssets;
  readonly catalog?: (() => rev.Catalog) | undefined;
  readonly git: () => rev.Git;
  readonly batchGit: rev.Git;
  readonly shadowMatch?: ((row: rev.Row, admitted: boolean, reader: string) => boolean) | undefined;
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
    if (Object.hasOwn(row, "_adjudications")) throw new rev.PyValueError(BAD_ADJ);
    if (rev.truthy(row.adjudication_ids)) throw new rev.Defer("adjudicated rounds need history");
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

export function checkLinkedRound(
  i: rev.RecordInput,
  row: rev.Row,
  runs: readonly string[],
  linkedIssues: readonly string[],
  retry: rev.Retry,
  ev?: LinkedEvidence,
  names?: ReadonlySet<string>,
): string | undefined {
  const [repo, prRef, { path, aliases }] = [
    h.isStr(i.record.repo) ? i.record.repo : "",
    String(i.record.ref),
    i,
  ];
  const linked = readLinkedIssueRows({ path, repo, prRef, linkedIssues, aliases, names });
  const options = i.options as unknown as rev.ReviewOptions;
  return validateLinkedResolutions({
    turn: { ref: prRef, row },
    runs,
    linked,
    options,
    retry,
    ...ev,
  });
}

export const buildLinkedPair = (
  a: rev.Row,
  repoDir: string,
  git: rev.Git,
  inp: rev.RecordInput,
): PairCtx => ({
  git,
  repoDir,
  commandArgs: a,
  chainAutomaticMerges: inp.options.chain_automatic_merges === true,
});

/** Builds git/range/merge evidence contexts for linked-issue resolution checks. */
export function buildLinkedEvidence(p: LinkedEvidenceBuildInput): LinkedEvidence {
  const { a, root, env, inp, eff, names, shadowMatch } = p;
  const pair = buildLinkedPair(a, root, p.batchGit, inp);
  if (!hasRangeDiff(eff)) return { pair };
  const orchestratorRuns = () =>
    h.reviewAuthorRuns(inp.path, eff.ref, names, inp.aliases, {
      strict: true,
      roles: ["orchestrator"],
      ...(shadowMatch ? { shadowMatch } : {}),
    });
  const allowSameFamily = rev.rangeDiscovery({
    args: a,
    policy: inp.options.cross_family_high_risk,
    assets: p.assets.map,
    now: () => h.stampToNow(h.nowIso(a.now)),
    path: inp.path,
    effective: eff,
    names,
    aliases: inp.aliases,
    match: (row, hit) => (shadowMatch ? shadowMatch(row, hit, "scope") : hit),
  });
  let cachedCat: rev.Catalog | undefined;
  const safeCatalog = (): rev.Catalog => {
    if (cachedCat !== undefined) return cachedCat;
    try {
      const ap = h.named(a.assets) ?? rev.assetsPath(env, env.HOME ?? "");
      cachedCat = p.catalog?.() ?? rev.loadTextCatalog(rev.catalogFile(a.catalog), ap);
      return cachedCat;
    } catch (err) {
      if (err instanceof rev.Defer || h.deferralReason(err) !== undefined) throw err;
      throw new rev.PyValueError("pass a readable --catalog for range-diff evidence");
    }
  };
  if (eff.scope === "merge-resolution") {
    const git = p.git();
    return {
      pair,
      merge: {
        git,
        repoDir: root,
        path: inp.path,
        aliases: inp.aliases,
        implementerRuns: p.turn.implementers,
        orchestratorRuns,
        preserves: (source, target) => rev.preservesPatch(git, source, target),
        requested: p.turn.requested,
        a,
        catalog: safeCatalog,
        env,
        chainAutomaticMerges: h.isSet(inp.options.chain_automatic_merges),
        crossFamilyHighRisk: h.isSet(inp.options.cross_family_high_risk),
        allowSameFamily,
        ...(shadowMatch ? { shadowMatch } : {}),
      },
    };
  }
  return {
    pair,
    range: {
      ...pair,
      catalog: safeCatalog,
      authorFor: rev.implementationReceipts(
        inp.path,
        String(eff.repo),
        String(eff.ref),
        inp.aliases,
        shadowMatch ? { shadowMatch } : undefined,
      ),
      implementerRuns: p.turn.implementers,
      rangeAuthorRuns: new Set([...p.turn.implementers, ...orchestratorRuns()]),
      allowSameFamily,
      crossFamilyHighRisk: inp.options.cross_family_high_risk,
      textOnlyPaths: inp.options.text_only_paths,
    },
  };
}

function resolvePair(i: LinkedEvidence): PairCtx | undefined {
  const raw =
    i.pair ??
    i.range ??
    (i.merge === undefined
      ? undefined
      : {
          git: i.merge.git,
          repoDir: i.merge.repoDir,
          commandArgs: i.merge.a,
          chainAutomaticMerges: i.merge.chainAutomaticMerges,
        });
  return raw === undefined ? undefined : { ...raw, git: strict(raw.git) };
}

function checkRangeDiffTurn(
  i: LinkedValidateInput,
  earlierEntries: readonly rev.Recorded[],
  earlierRows: readonly rev.Row[],
): string | undefined {
  const { turn: t, runs: rs, options: o, retry: ry } = i;
  const ownRows = [...earlierEntries.filter((r) => r.ref === t.ref).map((r) => r.row), t.row];
  if (t.row.scope === "merge-resolution") {
    if (i.merge === undefined)
      throw new rev.Defer("range-diff evidence verification is not ported");
    return validateMergeEvidence(t.row, ownRows.length, ownRows, rs, o, ry, i.merge);
  }
  if (i.range === undefined) throw new rev.Defer("range-diff evidence verification is not ported");
  if (t.row.scope === "range-diff" && rs.length > 0 && !rev.truthy(t.row.delta_from)) {
    const priors = new Set<string>();
    for (const p of earlierRows) {
      const k = p.base !== t.row.base && resolutionTarget(p) ? rev.runKey(p.run_id) : undefined;
      if (k !== undefined) priors.add(k);
    }
    if (rs.every((run) => priors.has(rev.runKey(run) ?? "")))
      throw new rev.Defer("complex historical rebase-from needs Python");
  }
  return validateRangeEvidence(i.range, {
    effective: t.row,
    n: ownRows.length,
    rows: ownRows,
    explicit: rev.truthy(t.row.delta_from) ? [] : rs,
    options: o,
    retry: ry,
  });
}

function checkRangePairs(
  pair: PairCtx | undefined,
  row: rev.Row,
  pairs: readonly (readonly [number, rev.Row])[],
  options: rev.ReviewOptions,
  earlierRows: readonly rev.Row[],
): string | undefined {
  if (pair === undefined) {
    const ok = (rn: number, p: rev.Row) =>
      ["clean", "nonblocking"].includes(rev.reviewOutcome(p, rn, options));
    if (rev.truthy(row.delta_from) && pairs.some(([rn, p]) => !ok(rn, p)))
      throw new rev.Defer("delta resolution verification requires git checks");
    if (pairs.some(([, p]) => p.base !== row.base || p.head !== row.head))
      throw new rev.Defer("cross-range resolution verification requires git checks");
    return undefined;
  }
  try {
    const adv = rev.truthy(row.delta_from)
      ? emptyDeltaAction(pair, row, pairs, options, earlierRows)
      : undefined;
    if (adv !== undefined) return `hold review; ${adv}`;
    validateResolutionRanges(pair, row, pairs, options, earlierRows);
    return undefined;
  } catch (err) {
    if (err instanceof EvidenceError || err instanceof rev.PyValueError) return err.message;
    throw err;
  }
}

function assertDistinctRuns(
  all: readonly rev.Recorded[],
  turn: Pick<rev.Recorded, "ref" | "row">,
  idx: number,
): void {
  const seen = new Map<string, string>();
  const add = (ref: string, row: rev.Row) => {
    const k = rev.runKey(row.run_id);
    if (k !== undefined && (seen.get(k) ?? ref) !== ref) throw new rev.Defer("run under two refs");
    if (k !== undefined) seen.set(k, ref);
  };
  for (let j = 0; j < all.length; j++) {
    const entry = all[j];
    if (entry !== undefined) add(entry.ref, j === idx ? turn.row : entry.row);
  }
  if (idx < 0) add(turn.ref, turn.row);
}

function checkEarlierHistory(
  row: rev.Row,
  earlierEntries: readonly rev.Recorded[],
  earlierRows: readonly rev.Row[],
): void {
  if (earlierEntries.some((r) => r.row.scope === "merge-resolution"))
    throw new rev.Defer("merge-resolution resolution history is not ported");
  if (earlierRows.some((r) => hasRangeDiff(r)))
    throw new rev.Defer("range-diff resolution history is not ported");
  if (rev.truthy(row.delta_from) && earlierRows.some((r) => rev.truthy(r.delta_from)))
    throw new rev.Defer("chained delta resolution history requires Python");
}

/** Validates `--resolves` across PR and linked-issue rounds at the turn's original `at` position. */
export function validateLinkedResolutions(i: LinkedValidateInput): string | undefined {
  const { turn: t, runs: rs, linked: l, options: o, retry: ry } = i;
  const all = rev.linkedRows(l.pr, l.issues);
  const idx = all.findIndex((r) => r.ref === t.ref && rev.sameRun(r.row.run_id, t.row.run_id));
  if (rs.length > 0 || hasRangeDiff(t.row)) assertDistinctRuns(all, t, idx);
  const [earlierEntries, own] = [idx < 0 ? all : all.slice(0, idx), new Set(l.pr)];
  const earlierRows = earlierEntries
    .filter((r) => !own.has(r) || r.ref === t.ref)
    .map((r) => r.row);
  if (rs.length > 0) checkEarlierHistory(t.row, earlierEntries, earlierRows);
  if (hasRangeDiff(t.row)) {
    const rangeErr = checkRangeDiffTurn(i, earlierEntries, earlierRows);
    if (rangeErr !== undefined) return rangeErr;
  }
  if (rs.length === 0) return undefined;
  const pair = resolvePair(i);
  const rng = (pairs: readonly (readonly [number, rev.Row])[]) =>
    checkRangePairs(pair, t.row, pairs, o, earlierRows);
  if (idx < 0) return rev.linkedResolutions(t, rs, l, o, ry, rng);
  const up = all.slice(0, idx + 1).map((r, j) => (j === idx ? { ...r, row: t.row } : r));
  const cts = rev.refRounds(
    up.map((r) => r.row),
    up.map((r) => r.ref),
    { ...o },
  );
  const rows = all.map((r) => (own.has(r) && r.ref !== t.ref ? {} : r.row));
  const c = rev.checkResolutions(t.row, idx + 1, o, rs, rows, ry, cts);
  return c.kind === "invalid" ? c.message : rng(c.resolutions);
}
