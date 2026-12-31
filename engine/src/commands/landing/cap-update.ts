// A preserved patch still needs an independent review selected after the original verdict.
import { spawnSync } from "node:child_process";

import { gitEnv, GIT_TIMEOUT_MS } from "../../core/entry.ts";
import * as models from "../../reviewer-selection/entry.ts";
import * as rev from "../review/entry.ts";
import { capBinding, independentReviewer } from "../review/node-cap-update.ts";
import { Defer, PyValueError } from "../review/node-round-adapters.ts";
import { authors, updatedRangeAction } from "./cap-eligibility.ts";
import * as ld from "./entry.ts";
import { loadCat, type RC } from "./node-reviews.ts";
import { scopeRows } from "./review-authors.ts";

type Row = rev.Row;

export function verbatimPatchId(rc: RC, bytes: string): string {
  // scriptc accepts string stdin. Latin-1 sends each code unit back as its original
  // byte, even for unquoted paths and text that the UTF-8 Git port would reject.
  const result = spawnSync("git", ["--no-replace-objects", "patch-id", "--verbatim"], {
    cwd: rc.pre.repoDir,
    env: gitEnv(rc.o.env, Object.keys(rc.o.env)),
    input: bytes,
    encoding: "latin1",
    timeout: GIT_TIMEOUT_MS,
    killSignal: "SIGKILL",
    maxBuffer: Number.POSITIVE_INFINITY,
  });
  if (result.error || result.status !== 0) throw new Defer("cap patch-id failed");
  const ids = result.stdout.trim().split(" ");
  if (ids.length !== 2 || !ids.every(rev.isCommitSha)) throw new Defer("cap patch-id output");
  return ids[0] as string;
}

const discovery = (a: Row) => ({ available: a.available, reviewDiscovery: a.review_discovery });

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
  if (typeof row.repo !== "string" || typeof row.ref !== "string")
    throw new Defer("cap author scope");
  const { names, primary } = authors(rc, final, row, true, row);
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
  const bound = capBinding(
    rc.entries ?? [],
    aliases,
    row,
    final,
    (name) => resolve(name) === reviewer,
    undefined,
  );
  if (!bound) return false;
  return independent(rc, final, bound, names, catalog, author, reviewer);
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
  const policy = rev.truthy(final.cap_cycle)
    ? rc.pre.li.target.policy
    : rev.projectOptions(rc.pre.repoDir, false);
  const explicit = rev.explicitCrossFamily(policy);
  return independentReviewer({
    names,
    catalog,
    reviewer,
    required,
    options,
    explicit,
    exposed,
    usable,
  });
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
