// O18-2: bound correction-round validation and reviewer eligibility (orch_review_correction.validate).
import { parseAssets, pyRepr } from "../../core/entry.ts";
import { isNonblockingCorrectionOnly } from "../../review-budget/verdict-reconcile.ts";
import {
  family,
  loadTextCatalog,
  resolveImplementer,
  resolveModel,
} from "../../reviewer-selection/entry.ts";
import { checked, invalid, same } from "../landing/cap-reservations.ts";
import { activeCapBinding, transitionCap, type CapFacts } from "../landing/cap-state.ts";
import { optStr, type Target } from "../landing/entry.ts";
import {
  correctionAuthors,
  defer,
  isStr,
  resolveCatalogPaths,
  type Authors,
  type CorrectionContext,
} from "./node-correction-authors.ts";
import * as rev from "./node-round-adapters.ts";

function checkEligibility(
  ctx: CorrectionContext,
  target: Target,
  options: rev.Row,
  authors: Authors,
  row: rev.Row,
  receipt: rev.Row,
  bound: rev.Row,
): boolean {
  const { ap, catPath } = resolveCatalogPaths(ctx);
  const catalog = loadTextCatalog(catPath, ap);
  const resolveM = (v: unknown) => resolveModel(catalog, v)[0];
  const reviewer = resolveM(row.model);
  const authorFamilies = new Set<string>();
  let excluded = false;
  for (const name of authors.names) {
    if (typeof name !== "string") return defer("cap author name");
    const author = resolveImplementer(catalog, name);
    const fam = family(author);
    if (!author || fam === undefined) {
      if (!rev.isAscii(name)) return defer("non-ASCII author model");
      return invalid(`restore model ${pyRepr(name)} in the catalog and run orch.py check`);
    }
    if (reviewer !== undefined && !rev.freshContextEligible(author, reviewer)) excluded = true;
    authorFamilies.add(fam);
  }
  const asSet = (v: unknown): Set<string> => {
    const list = v === undefined ? [] : v;
    if (!Array.isArray(list) || !list.every((x): x is string => typeof x === "string"))
      return defer("cap families");
    return new Set<string>([...list, ...(authorFamilies.size > 1 ? [...authorFamilies] : [])]);
  };
  const required =
    rev.truthy(options.cross_family_high_risk) && (receipt.risk === "high" || row.risk === "high");
  const revFam = family(reviewer);
  const allowed = rev.sameFamilyAllowed(
    required,
    options,
    rev.explicitCrossFamily(target.policy),
    asSet(receipt.review_families),
    revFam,
    asSet(receipt.usable_review_families),
  );
  return (
    reviewer !== undefined &&
    !excluded &&
    (allowed || !authorFamilies.has(revFam ?? "")) &&
    reviewer === resolveM(bound.model) &&
    resolveM(row.implementer) === resolveM(authors.primary)
  );
}

function validateBoundReceipt(
  ctx: CorrectionContext,
  git: rev.Git,
  target: Target,
  sel: string,
  row: rev.Row,
  cycle: rev.CorrectionCycle,
  options: rev.Row,
): string | undefined {
  const { ap } = resolveCatalogPaths(ctx);
  const parsed = parseAssets(ctx.assets.text, ap, undefined, true);
  const stamp = rev.instant(ctx.now);
  if (stamp === undefined) return defer("cannot parse gate timestamp");
  const assetMap = parsed.ok ? parsed.assets : ctx.assets.map;
  const { receipt, bound } = rev.lookup(sel, assetMap, ctx.path, stamp.micros);
  const hasFields =
    rev.truthy(row.provider) &&
    rev.truthy(row.effort) &&
    rev.truthy(row.model) &&
    rev.truthy(row.implementer);
  if (!hasFields)
    return "restore the bound reviewer's model, provider, effort and author, then rerun land-check";
  const { slot } = cycle;
  const authors = correctionAuthors(
    ctx,
    git,
    String(row.ref),
    cycle.spend,
    String(slot.base),
    String(slot.head),
  );
  const matchKeys = ["cycle", "base", "head"];
  const ok =
    bound !== undefined &&
    rev.validBinding(bound, receipt) &&
    rev.sameRun(bound.get("worker_run"), row.run_id) &&
    matchKeys.every((k) => slot[k] === receipt.get(k) && slot[k] === bound.get(k)) &&
    receipt.get("rung") === bound.get("requested") &&
    ["provider", "effort"].every((k) => row[k] === bound.get(k)) &&
    checkEligibility(
      ctx,
      target,
      options,
      authors,
      row,
      rev.reviewRow(receipt, { allowFloat: true }),
      rev.reviewRow(bound, { allowFloat: true }),
    );
  return ok
    ? undefined
    : `restore the original eligible reviewer receipt and rerun review-round --selection ${rev.shellQuote(sel)}`;
}

export function recordFinalVerdict(
  facts: CapFacts,
  slot: rev.Row,
  final: rev.Row,
  options: rev.Row,
  close: string,
): CapFacts {
  if (
    facts.fixOrigin !== null &&
    final.cap_decision === "land" &&
    !isNonblockingCorrectionOnly(final, options)
  )
    return invalid(`corrected review has findings; run ${close}`);
  const cycleId = facts.active?.cycle;
  const badMeta =
    slot.cap_v1 === 1 &&
    (final.cap_cycle !== cycleId || (final.cap_selection ?? null) !== (slot.selection ?? null));
  if (!same(final, slot) || rev.truthy(final.unexecuted) || badMeta)
    return invalid("restore the verdict for the exact bound review and rerun land-check");
  const binding = activeCapBinding(facts);
  if (binding === null)
    return invalid(
      "restore consistent review-cap reservations and their original reviewer receipts, then rerun land-check",
    );
  const verdict = {
    tag: "verdict" as const,
    binding,
    receipt: String(final.run_id),
    clean: final.cap_decision === "land",
  };
  return checked(transitionCap(facts, { tag: "intent", event: "RECORD", evidence: verdict }));
}

export function validateCorrectionCycle(
  ctx: CorrectionContext,
  git: rev.Git,
  getTarget: () => Target,
  loadFacts: (handle: unknown) => CapFacts,
  pendingText: (ref: string, repo: string, cycle: rev.CorrectionCycle) => string,
  row: rev.Row,
  rawCycle: rev.Cycle,
  options: rev.Row,
): string | undefined {
  const cycle = rawCycle as rev.CorrectionCycle;
  const [{ slot }, ref, repo] = [cycle, String(row.ref), String(row.repo)];
  const sel = isStr(slot.selection) ? slot.selection : null;
  try {
    if (rev.truthy(row.unexecuted)) {
      const missing = (row.unexecuted as readonly string[]).join(", ");
      return `hold required verification (${missing}); complete it on the bound run; ${pendingText(ref, repo, cycle)}`;
    }
    const rawSel = optStr(ctx.a, "selection");
    const aSel = isStr(rawSel) ? rawSel : null;
    const mismatch =
      cycle.changed ||
      row.dirty !== false ||
      rev.truthy(row.delta_from) ||
      rev.truthy(row.scope) ||
      !rev.sameRun(row.run_id, slot.worker_run) ||
      sel !== aSel ||
      !same(row, slot);
    if (mismatch) return pendingText(ref, repo, cycle);
    if (sel === null)
      return loadFacts(cycle.facts).fixOrigin !== null
        ? "restore the corrected candidate's selection receipt and rerun land-check"
        : undefined;
    return validateBoundReceipt(ctx, git, getTarget(), sel, row, cycle, options);
  } catch (error) {
    if (error instanceof rev.PyValueError) return error.message;
    throw error;
  }
}
