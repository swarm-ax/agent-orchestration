// The author scope and reviewer checks for a bound correction, before the landing lock.
import { shellQuote } from "../../commands-dispatch/pycompat.ts";
import * as models from "../../reviewer-selection/entry.ts";
import * as rev from "../review/entry.ts";
import { entryRole, parsePme } from "../review/ledger-fields.ts";
import { Defer } from "../review/report-text.ts";
import { freshContextEligible } from "../review/review-models.ts";
import { lookup, validBinding } from "../review/selection-receipt.ts";
import * as ld from "./entry.ts";
import { PyValueError } from "./forge/errors.ts";
import { loadCat, type RC } from "./node-reviews.ts";

type Row = rev.Row;
const roles = ["implementer", "orchestrator"];
function commits(rc: RC, row: Row) {
  if (!rev.isCommitSha(String(row.base)) || !rev.isCommitSha(String(row.head)))
    throw new Defer("cap author range");
  const range = String(row.base) + ".." + String(row.head);
  const result = rc.git(["--no-replace-objects", "rev-list", "--parents", range, "--"]);
  if (result.code !== 0) throw new Defer("cap author history");
  return new Map(
    result.text
      .trim()
      .split("\n")
      .map((line) => [line.split(" ")[0], line.split(" ").length]),
  );
}

const authored = ({ event, role }: Row) =>
  event === "implementation" ||
  event === "self-review" ||
  ((event === "select" || event === "complete") && roles.includes(String(entryRole({ role }))));
const primaryAuthor = (row: Row, slot: Row) =>
  row.event === "implementation" &&
  row.base === slot.base &&
  row.head === slot.head &&
  rev.truthy(row.model) &&
  roles.includes(String(row.role));
function authors(rc: RC, spend: Row, slot: Row) {
  const original = commits(rc, spend);
  const current = commits(rc, slot);
  const names = new Set([spend.implementer]);
  const { lp } = rc.pol;
  let primary: Row | undefined;
  for (const [, raw] of rc.entries ?? []) {
    const anchor = raw.get("head");
    if (typeof anchor !== "string" || (!original.has(anchor) && !current.has(anchor))) continue;
    if (
      ld.aliasRepo(raw.get("repo"), lp.aliases) !== lp.repo ||
      rev.capRefKey(raw.get("ref")) !== rev.capRefKey(lp.ref)
    )
      continue;
    const row = rev.reviewRow(raw, { allowFloat: true });
    if (row.event === "review-round") names.add(row.implementer);
    else if (authored(row)) {
      names.add(row.model);
      names.add(parsePme(row.effective)?.[1]);
      if (!primaryAuthor(row, slot)) continue;
      if (primary && !rev.pyEquals(primary, row)) throw new Defer("cap author conflict");
      primary = row;
    }
  }
  for (const [sha, count] of current)
    if (count > 2 && !original.has(sha)) throw new Defer("cap automatic merge");
  names.delete(undefined);
  names.delete(null);
  return { names, primary: String(primary?.model ?? spend.implementer) };
}

export function pending(rc: RC, ref: string, spend: Row, slot: Row): string {
  const { a, pre, pol } = rc;
  const root = pre.repoDir;
  const repo = pol.lp.repo ?? "";
  const implementer = () => {
    const { primary } = authors(rc, spend, slot);
    const id = models.resolveImplementer(loadCat(pre), primary)?.get("id");
    return typeof id === "string" ? id : primary;
  };
  const select = (base: string, head: string) => {
    const used = new Set<string | undefined>();
    for (const [, row] of rc.entries ?? [])
      if (["select-receipt", "dispatch-check", "select"].some((e) => e === row.get("event")))
        used.add(rev.runKey(row.get("run_id")));
    let n = 1;
    while (used.has(`review-${head}-${n}`)) n++;
    const offers = ld.optStr(a, "available") ?? "@available-models.txt";
    const setup = offers.startsWith("@")
      ? "save current provider:model offers in available-models.txt; "
      : "";
    const args = ["--role", "reviewer", "--final-review", "--repo", repo];
    args.push("--ref", ref, "--repo-dir", root, "--base", base, "--head", head);
    args.push("--implementer", implementer(), "--complexity", "hard");
    args.push("--risk", ld.optStr(a, "risk") ?? "high");
    args.push("--available", offers, "--run-id", `review-${head}-${n}`);
    return setup + "run " + ld.orchCommand(a, "select", args, ["assets", "catalog", "ledger"]);
  };
  const action = (selection: unknown) =>
    rev.truthy(slot.worker_run) ? "review" : rev.truthy(selection) ? "dispatch" : "recover";
  return rev.pendingCorrection({ a, root, repo, ref, slot, action, select, implementer });
}

function eligible(rc: RC, spend: Row, slot: Row, row: Row, receipt: Row, bound: Row) {
  const { names, primary } = authors(rc, spend, slot);
  const catalog = loadCat(rc.pre);
  const resolve = (value: unknown) => models.resolveModel(catalog, value)[0];
  const reviewer = resolve(row.model);
  const families = new Set<string>();
  let excluded = false;
  for (const name of names) {
    if (typeof name !== "string") throw new Defer("cap author name");
    const author = models.resolveImplementer(catalog, name);
    const family = models.family(author);
    if (!author || family === undefined) throw new Defer("cap author model");
    if (reviewer && !freshContextEligible(author, reviewer)) excluded = true;
    families.add(family);
  }
  const exposed = (value: unknown) => {
    const list = value === undefined ? [] : value;
    if (!Array.isArray(list) || !list.every((x) => typeof x === "string"))
      throw new Defer("cap families");
    return new Set<string>([...list, ...(families.size > 1 ? families : [])]);
  };
  const { options } = rc.pol.lp;
  const required =
    rev.truthy(options.cross_family_high_risk) && (receipt.risk === "high" || row.risk === "high");
  const family = models.family(reviewer);
  const explicit = rev.explicitCrossFamily(rc.pre.li.target.policy);
  const allowed = rev.sameFamilyAllowed(
    required,
    options,
    explicit,
    exposed(receipt.review_families),
    family,
    exposed(receipt.usable_review_families),
  );
  return (
    reviewer !== undefined &&
    !excluded &&
    (allowed || !families.has(family ?? "")) &&
    reviewer === resolve(bound.model) &&
    resolve(row.implementer) === resolve(primary)
  );
}

export function validate(rc: RC, spend: Row, slot: Row, row: Row, fix: boolean): void {
  if (row.dirty !== false || rev.truthy(row.delta_from) || rev.truthy(row.scope))
    throw new PyValueError("rerun land-check for the recorded final verdict");
  const { lp, ledgerPath } = rc.pol;
  if (row.repo !== lp.repo || row.ref !== lp.ref) throw new Defer("cap author scope");
  const runs = rev.reviewAuthorRuns(ledgerPath, row.ref, new Set([String(row.repo)]), lp.aliases, {
    strict: true,
    roles,
  });
  if (
    runs.has(String(rev.runKey(row.run_id))) ||
    !rev.identifiedReviewRun(row) ||
    !(rev.truthy(row.evidence) || rev.truthy(row.report))
  )
    throw new PyValueError(
      "restore the independent full review and its original evidence, then rerun land-check",
    );
  if (!rev.truthy(slot.selection)) {
    if (fix)
      throw new PyValueError(
        "restore the corrected candidate's selection receipt and rerun land-check",
      );
    return;
  }
  validateSelection(rc, spend, slot, row);
}

function validateSelection(rc: RC, spend: Row, slot: Row, row: Row) {
  const { lp, ledgerPath } = rc.pol;
  if (slot.cycle === undefined) throw new Defer("missing cap selection cycle");
  const decode = (r: rev.Entry[1]) => rev.reviewRow(r, { allowFloat: true });
  const selection = String(slot.selection);
  const now = lp.now.getTime() * 1000;
  const { receipt, bound } = lookup(selection, lp.approvalAssets, ledgerPath, now);
  if (!rev.truthy(row.implementer))
    throw new PyValueError(
      "restore the bound reviewer's model, provider, effort and author, then rerun land-check",
    );
  if (
    !bound ||
    !validBinding(bound, receipt) ||
    !rev.sameRun(bound.get("worker_run"), row.run_id) ||
    ["cycle", "base", "head"].some((k) => slot[k] !== receipt.get(k) || slot[k] !== bound.get(k)) ||
    receipt.get("rung") !== bound.get("requested") ||
    ["provider", "effort"].some((k) => row[k] !== bound.get(k)) ||
    !eligible(rc, spend, slot, row, decode(receipt), decode(bound))
  )
    throw new PyValueError(
      "restore the original eligible reviewer receipt and rerun review-round --selection " +
        shellQuote(selection),
    );
}
