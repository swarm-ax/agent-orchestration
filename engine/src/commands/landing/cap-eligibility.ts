// The author scope and reviewer checks for a bound correction, before the landing lock.
import { shellQuote, isAscii } from "../../commands-dispatch/pycompat.ts";
import { pyRepr } from "../../core/entry.ts";
import * as models from "../../reviewer-selection/entry.ts";
import * as rev from "../review/entry.ts";
import { entryRole, ledgerRefKey, parsePme } from "../review/ledger-fields.ts";
import { freshContextEligible } from "../review/review-models.ts";
import { lookup, validBinding } from "../review/selection-receipt.ts";
import * as ld from "./entry.ts";
import { PyValueError } from "./forge/errors.ts";
import { loadCat, reviewOnlyForgeRef, type RC } from "./node-reviews.ts";

const { Defer } = models;
type Row = rev.Row;
const roles = ["implementer", "orchestrator"];
function commits(rc: RC, row: Row) {
  if (!rev.isCommitSha(String(row.base)) || !rev.isCommitSha(String(row.head)))
    throw new Defer("cap author range");
  const range = String(row.base) + ".." + String(row.head);
  const result = rc.git([
    "--no-replace-objects",
    "rev-list",
    "--reverse",
    "--parents",
    range,
    "--",
  ]);
  if (result.code !== 0)
    throw new PyValueError(
      "restore the review history with " + ld.gitFix(rc.pre.repoDir, ["fetch", "--all"]),
    );
  const counts = new Map<string, number>();
  for (const line of result.text.trim().split("\n")) {
    const parts = line.split(" ");
    if (line !== "") counts.set(parts[0] ?? "", parts.length);
  }
  return counts;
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
function scopeEvidence({
  ref: _ref,
  ref_identity: _identity,
  ref_shadow: _shadow,
  ...evidence
}: Row) {
  return evidence;
}

function addCommits(target: Set<string>, found: Map<string, number>) {
  found.forEach((_, sha) => {
    target.add(sha);
  });
}

function collectIntermediateRebases(
  rc: RC,
  refKey: unknown,
  seenRanges: Set<string>,
  allCommits: Set<string>,
  names: Set<unknown>,
) {
  const { lp } = rc.pol;
  for (const [, raw] of rc.entries ?? []) {
    const decision = raw.get("cap_decision");
    const matching =
      raw.get("event") === "review-round" &&
      raw.get("full_rebase") === true &&
      (decision === "land" || decision === "close-and-redesign") &&
      ld.aliasRepo(raw.get("repo"), lp.aliases) === lp.repo &&
      rev.capRefKey(raw.get("ref")) === refKey;
    if (!matching) continue;
    const row = rev.reviewRow(raw, { allowFloat: true });
    names.add(row.implementer);
    const key = JSON.stringify([row.base, row.head]);
    if (
      !seenRanges.has(key) &&
      rev.isCommitSha(String(row.base)) &&
      rev.isCommitSha(String(row.head))
    ) {
      seenRanges.add(key);
      addCommits(allCommits, commits(rc, row));
    }
  }
}

export function authors(
  rc: RC,
  spend: Row,
  slot: Row,
  includeRebases = false,
): { names: Set<unknown>; primary: string } {
  const original = commits(rc, spend);
  const current = commits(rc, slot);
  const allCommits = new Set<string>();
  addCommits(allCommits, original);
  addCommits(allCommits, current);
  const names = new Set([spend.implementer]);
  const { lp } = rc.pol;
  const refKey = rev.capRefKey(lp.ref);
  if (includeRebases) {
    const seenRanges = new Set<string>([
      JSON.stringify([spend.base, spend.head]),
      JSON.stringify([slot.base, slot.head]),
    ]);
    collectIntermediateRebases(rc, refKey, seenRanges, allCommits, names);
  }
  let primary: Row | undefined;
  let conflict = false;
  for (const [, raw] of rc.entries ?? []) {
    const anchor = raw.get("head");
    if (typeof anchor !== "string" || !allCommits.has(anchor)) continue;
    if (
      ld.aliasRepo(raw.get("repo"), lp.aliases) !== lp.repo ||
      rev.capRefKey(raw.get("ref")) !== refKey
    )
      continue;
    const row = rev.reviewRow(raw, { allowFloat: true });
    if (row.event === "review-round") names.add(row.implementer);
    else if (authored(row)) {
      names.add(row.model);
      names.add(parsePme(row.effective)?.[1]);
      if (!primaryAuthor(row, slot)) continue;
      const evidence = scopeEvidence(row);
      primary ??= evidence;
      if (!rev.pyEquals(primary, evidence)) conflict = true;
    }
  }
  current.forEach((count, sha) => {
    if (count > 2 && !original.has(sha)) throw new Defer("cap automatic merge");
  });
  if (conflict)
    throw new PyValueError("reconcile conflicting scope author receipts for the current range");
  names.delete(undefined);
  names.delete(null);
  return { names, primary: String(primary?.model ?? spend.implementer) };
}

function rangeImplementer(rc: RC, spend: Row, slot: Row) {
  const { primary } = authors(rc, spend, slot);
  const id = models.resolveImplementer(loadCat(rc.pre), primary)?.get("id");
  return typeof id === "string" ? id : primary;
}

function nextSelection(rc: RC, head: string) {
  const used = new Set<string | undefined>();
  for (const [, row] of rc.entries ?? []) {
    const event = row.get("event");
    if (event === "select") {
      const role = row.get("role");
      if (
        !(role === "reviewer" && rev.truthy(row.get("base"))) &&
        entryRole({ role }) !== "implementer"
      )
        continue;
    } else if (event !== "select-receipt" && event !== "dispatch-check") continue;
    used.add(rev.runKey(row.get("run_id")));
  }
  let n = 1;
  while (used.has(`review-${head}-${n}`)) n++;
  return `review-${head}-${n}`;
}

export function updatedRangeAction(
  rc: RC,
  ref: string,
  spend: Row,
  base: string,
  head: string,
  only = false,
): string {
  const { a, pre, pol } = rc;
  const root = pre.repoDir;
  const repo = pol.lp.repo ?? "";
  const implementer = rangeImplementer(rc, spend, { base, head });
  const offers = (ld.optStr(a, "available") ?? "") || "@available-models.txt";
  const setup = offers.startsWith("@")
    ? "save current provider:model offers in available-models.txt; "
    : "";

  const files = ["assets", "catalog", "ledger"];
  const risk = (ld.optStr(a, "risk") ?? "") || "high";
  const selection = nextSelection(rc, head);
  const range = ["--base", base, "--head", head];
  // Commands use the original claim when the policy uses a fallback label.
  const claim = reviewOnlyForgeRef(a, pol.lp.ref) ?? ref;
  const common = ["--ref", claim, "--repo-dir", root, ...range];
  const args = ["--role", "reviewer", "--final-review", "--repo", repo, ...common];
  args.push("--implementer", implementer, "--complexity", "hard");
  args.push(
    "--risk",
    !only && pol.lp.required ? "high" : risk,
    "--available",
    offers,
    "--run-id",
    selection,
  );
  const select = setup + "run " + ld.orchCommand(a, "select", args, files);
  if (only) return select;
  const selected = [...common, "--selection", selection];
  const dispatch = ld.orchCommand(
    a,
    "dispatch-check",
    ["--final-review", ...selected, "--observed", selection + ".json"],
    files,
  );
  const record = ld.orchCommand(
    a,
    "review-round",
    [
      "--repo-name",
      repo,
      ...selected,
      "--implementer",
      implementer,
      "--from-report",
      selection + ".md",
      "--evidence",
      selection,
    ],
    files,
  );
  const retry = ["--repo", root, "--repo-name", repo, "--ref", claim, "--risk", risk, ...range];
  const land = ld.landCheckCommand(a, retry, ["repo", "repo_name", "ref", "risk", "base", "head"]);
  const available = setup ? " --available @available-models.txt" : "";
  return `${select}; dispatch the selected reviewer for ${base}..${head} (full), save the observation in ${selection}.json and the verdict in ${selection}.md; run ${dispatch}; run ${record}; run ${land}${available}`;
}

export function pending(rc: RC, ref: string, spend: Row, slot: Row): string {
  const { a, pre, pol } = rc;
  const root = pre.repoDir;
  const repo = pol.lp.repo ?? "";
  const implementer = () => rangeImplementer(rc, spend, slot);
  const select = (base: string, head: string) =>
    updatedRangeAction(rc, ref, spend, base, head, true);
  const action = (selection: unknown) =>
    rev.truthy(slot.worker_run) ? "review" : rev.truthy(selection) ? "dispatch" : "recover";
  return rev.pendingCorrection({ a, root, repo, ref, slot, action, select, implementer });
}

export function capAuthor(
  catalog: models.Catalog,
  name: unknown,
): { author: models.CatalogModel; family: string } {
  if (typeof name !== "string") throw new Defer("cap author name");
  const author = models.resolveImplementer(catalog, name);
  if (!author) {
    if (!isAscii(name)) throw new Defer("cap author spelling");
    throw new PyValueError(`restore model ${pyRepr(name)} in the catalog and run orch.py check`);
  }
  const family = models.family(author);
  if (family === undefined) throw new Defer("cap author family");
  return { author, family };
}

function eligible(rc: RC, spend: Row, slot: Row, row: Row, receipt: Row, bound: Row) {
  const { names, primary } = authors(rc, spend, slot);
  const catalog = loadCat(rc.pre);
  const resolve = (value: unknown) => models.resolveModel(catalog, value)[0];
  const reviewer = resolve(row.model);
  const families = new Set<string>();
  let excluded = false;
  for (const name of names) {
    const { author, family } = capAuthor(catalog, name);
    if (reviewer && !freshContextEligible(author, reviewer)) excluded = true;
    families.add(family);
  }
  const exposed = (value: unknown) => {
    const list = value === undefined ? [] : value;
    if (!Array.isArray(list) || !list.every((x) => typeof x === "string"))
      throw new Defer("cap families");
    return new Set<string>([...list, ...(families.size > 1 ? [...families] : [])]);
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
  const sameRef =
    rc.pre.prepared === null ? ledgerRefKey(row.ref) === ledgerRefKey(lp.ref) : row.ref === lp.ref;
  if (row.repo !== lp.repo || !sameRef) throw new Defer("cap author scope");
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
  const now = lp.now.ms * 1000;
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
