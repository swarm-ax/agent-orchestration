// A preserved patch still needs an independent review selected after the original verdict.
import { pyRepr } from "../../core/entry.ts";
import * as models from "../../reviewer-selection/entry.ts";
import * as rev from "../review/entry.ts";
import { Defer, isAscii } from "../review/report-text.ts";
import { freshContextEligible } from "../review/review-models.ts";
import { authors, updatedRangeAction } from "./cap-eligibility.ts";
import * as ld from "./entry.ts";
import { PyValueError } from "./forge/errors.ts";
import { loadCat, type RC } from "./node-reviews.ts";
import { scopeRows } from "./review-authors.ts";

type Row = rev.Row;
const discovery = (a: Row) => ({ available: a.available, reviewDiscovery: a.review_discovery });

function binding(rc: RC, row: Row, final: Row, matches: (model: string) => boolean) {
  const { aliases } = rc.pol.lp;
  const sameRange = (entry: Row) =>
    entry.role === "reviewer" && entry.base === row.base && entry.head === row.head;
  const matchesReviewer = (entry: Row) =>
    (entry.provider ?? null) === (row.provider ?? null) &&
    (entry.effort ?? null) === (row.effort ?? null) &&
    typeof entry.model === "string" &&
    matches(entry.model);
  const receipts = new Map<unknown, unknown>();
  let started = false;
  for (const [, raw] of rc.entries ?? []) {
    if (
      ld.aliasRepo(raw.get("repo"), aliases) !== row.repo ||
      rev.capRefKey(raw.get("ref")) !== rev.capRefKey(row.ref)
    )
      continue;
    const entry = rev.reviewRow(raw, { allowFloat: true });
    const { event, run_id: run, worker_run: worker } = entry;
    if (event === "review-round") {
      if (rev.sameRun(run, row.run_id)) break;
      if (rev.sameRun(run, final.run_id)) started = true;
    }
    if (!started || !sameRange(entry)) continue;
    const key = run ?? null;
    if (event === "select-receipt") receipts.set(key, entry.rung);
    if (event !== "select") continue;
    if (!rev.sameRun(worker, row.run_id)) {
      if (rev.truthy(worker)) return undefined;
      continue;
    }
    const rung = receipts.get(key);
    if (rev.truthy(rung) && rev.pyEquals(rung, entry.requested) && matchesReviewer(entry))
      return entry;
  }
  return undefined;
}

export function selectedReview(rc: RC, row: Row, final: Row): boolean {
  const { lp, ledgerPath } = rc.pol;
  const { options, aliases } = lp;
  if (
    rev.reviewOutcome(row, 1, options as unknown as rev.ReviewOptions) !== "clean" ||
    row.dirty !== false ||
    rev.truthy(row.delta_from) ||
    ["scope", "old_base", "old_head"].some((key) => Object.hasOwn(row, key)) ||
    !rev.identifiedReviewRun(row)
  )
    return false;
  if (row.repo !== lp.repo) throw new Defer("cap author scope");
  const { names, primary } = authors(rc, final, row);
  const runs = rev.reviewAuthorRuns(ledgerPath, row.ref, new Set([String(row.repo)]), aliases, {
    strict: true,
    roles: ["implementer", "orchestrator"],
    key: (label) => rev.capRefKey(label) ?? null,
  });
  if (runs.has(String(rev.runKey(row.run_id)))) return false;
  const catalog = loadCat(rc.pre);
  const resolve = (name: unknown) => models.resolveModel(catalog, name)[0];
  const reviewer = resolve(row.model);
  const author = typeof row.implementer === "string" ? resolve(row.implementer) : undefined;
  if (!reviewer || !author || author !== resolve(primary)) return false;
  const bound = binding(rc, row, final, (name) => resolve(name) === reviewer);
  if (!bound) return false;
  return independent(rc, final, bound, names, catalog, author, reviewer);
}

const RANGE_KEYS = ["scope", "old_base", "old_head"] as const;
const FINAL_BLOCKING = [
  "regression-vs-base",
  "security",
  "data-loss",
  "false-pass",
  "hang",
  "ci-fail",
] as const;

function rebaseFindingsBlocked(row: Row): boolean {
  if (row.result === "clean") return false;
  if (row.result === "regression") return true;
  const counts = rev.isMap(row.finding_classes) ? row.finding_classes : undefined;
  return (
    !counts ||
    Object.keys(counts).length === 0 ||
    FINAL_BLOCKING.some((kind) => Object.hasOwn(counts, kind))
  );
}

/** `check_cap_rebase` (orch_review_cap.py): validates a fresh identified review of an updated range
 *  and derives `full_rebase: true` and `cap_decision: "land"` on the returned receipt. */
export function checkCapRebase(
  git: rev.Git,
  row: Row,
  final: Row,
  rounds: readonly Row[],
): Record<string, unknown> {
  const base = typeof row.base === "string" ? row.base : "";
  const head = typeof row.head === "string" ? row.head : "";
  const validRange =
    base !== "" &&
    head !== "" &&
    base !== final.base &&
    head !== final.head &&
    base !== head &&
    !RANGE_KEYS.some((key) => Object.hasOwn(row, key)) &&
    !rev.truthy(row.delta_from) &&
    row.dirty === false &&
    rev.identifiedReviewRun(row) &&
    rounds.every((prior) => !rev.sameRun(prior.run_id, row.run_id)) &&
    rev.uniqueMergeBase(git, base, head) === base;
  if (!validRange) throw new PyValueError("invalid post-cap rebase review");
  if (rebaseFindingsBlocked(row)) throw new PyValueError("review findings require redesign");
  return { ...row, full_rebase: true, cap_decision: "land" };
}

function independent(
  rc: RC,
  final: Row,
  bound: Row,
  names: Set<unknown>,
  catalog: models.Catalog,
  author: models.CatalogModel,
  reviewer: models.CatalogModel,
) {
  const { lp } = rc.pol;
  const { required, options } = lp;
  const {
    assets,
    offers,
    poolId,
    models: offered,
  } = models.reviewOffers(catalog, rc.pre.assets, models.discovery(discovery(rc.a)));
  const risk = required
    ? "high"
    : (ld.optStr(bound, "risk") ?? "") || (ld.optStr(rc.a, "risk") ?? "") || "low";
  const floor = models.authorFloor(catalog, assets, author.get("id"), risk, bound.complexity);
  const exposed = new Set(models.families(offered));
  const usable = new Set(
    models.families(models.usableModels(catalog, assets, offers, lp.now, floor, poolId)),
  );
  const families = new Set<string>();
  let excluded = false;
  for (const name of names) {
    if (typeof name !== "string") throw new Defer("cap author name");
    const model = models.resolveImplementer(catalog, name);
    if (!model) {
      if (!isAscii(name)) throw new Defer("cap author spelling");
      throw new PyValueError(`restore model ${pyRepr(name)} in the catalog and run orch.py check`);
    }
    if (!freshContextEligible(model, reviewer)) excluded = true;
    const family = models.family(model);
    if (family === undefined) throw new Defer("cap author family");
    families.add(family);
  }
  if (families.size > 1)
    for (const family of families) {
      exposed.add(family);
      usable.add(family);
    }
  const family = models.family(reviewer);
  const policy = rev.truthy(final.cap_cycle)
    ? rc.pre.li.target.policy
    : rev.projectOptions(rc.pre.repoDir, false);
  const explicit = rev.explicitCrossFamily(policy);
  return (
    !excluded &&
    (!families.has(family ?? "") ||
      rev.sameFamilyAllowed(required, options, explicit, exposed, family, usable))
  );
}

export function updateRange(
  rc: RC,
  seen: rev.CapHistory,
  base: string,
  head: string,
): { reason: string; action: string } | null {
  const { lp, ledgerPath, parsed } = rc.pol;
  const { repo, ref, required, options } = lp;
  const { assets, assetsPath, prepared } = rc.pre;
  const { rounds, final } = seen;
  const input = {
    rounds,
    final,
    base,
    head,
    item: !!prepared?.item,
    ref,
    repo,
    ledgerPath,
    required,
    risk: rc.a.risk,
    discovery: discovery(rc.a),
    assets,
    options,
    parsed,
    now: lp.now,
    catalogPath: rev.catalogFile(rc.pre.catalogPath),
    assetsPath,
  };
  try {
    const verified = rev.acceptedUpdate(input, {
      shadowMatch: (_row, admitted) => admitted,
      selectedReview: (row, prior) => selectedReview(rc, row, prior),
      scopeRows: () => scopeRows(lp, rc.entries ?? [], true),
      observeDecision: () => undefined,
    });
    if (verified) {
      rc.a.base = base;
      rc.a.cap_source = [final.base, final.head];
      return null;
    }
    return {
      reason: "post-cap-base-update",
      action: updatedRangeAction(rc, ref, final, base, head),
    };
  } catch (error) {
    if (!(error instanceof PyValueError)) throw error;
    return { reason: "post-cap-update-blocked", action: error.message };
  }
}
