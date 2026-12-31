// The author scope and reviewer checks for a bound correction, before the landing lock.
import * as models from "../../reviewer-selection/entry.ts";
import * as rev from "../review/entry.ts";
import { capAuthor } from "../review/node-cap-update.ts";
import {
  AUTH_EVENTS,
  collectAuthors,
  makeCorrectionGit,
} from "../review/node-correction-authors.ts";
import { shellQuote, entryRole, PyValueError } from "../review/node-round-adapters.ts";
import { freshContextEligible } from "../review/review-models.ts";
import { lookup, validBinding } from "../review/selection-receipt.ts";
import * as ld from "./entry.ts";
import { loadCat, reviewOnlyForgeRef, type RC } from "./node-reviews.ts";

const { Defer } = models;
type Row = rev.Row;
const roles = ["implementer", "orchestrator"];
// Use the locked reader's snapshot for both the intermediate rebases and their authors.
export function authors(
  rc: RC,
  spend: Row,
  slot: Row,
  includeRebases = false,
  subject: Row = rc.pol.lp,
): ReturnType<typeof collectAuthors> {
  const { repo, ref } = subject;
  if (typeof repo !== "string" || typeof ref !== "string") throw new Defer("cap author scope");
  const key = rev.capRefKey(ref);
  function rows(contains: (anchor: unknown) => boolean) {
    const matches: Row[] = [];
    for (const [, raw] of rc.entries ?? []) {
      const event = raw.get("event");
      if (typeof event !== "string" || !AUTH_EVENTS.includes(event) || !contains(raw.get("head")))
        continue;
      if (
        ld.aliasRepo(raw.get("repo"), rc.pol.lp.aliases) === repo &&
        rev.capRefKey(raw.get("ref")) === key
      )
        matches.push(rev.reviewRow(raw, { allowFloat: true }));
    }
    return matches;
  }
  // The replay port redirects objects after merge-tree. The independent bare repository
  // needs the checkout's persistent objects as its alternate, never that temporary store.
  const root = rc.pre.repoDir;
  const git: rev.Git = (args, input) =>
    args[0] === "rev-parse" && args.includes("--git-path")
      ? makeCorrectionGit(root, rc.o.env)(args, input)
      : rc.git(args, input);
  const command = (base: string, head: string) => {
    const args = ["--repo", root, "--base", base, "--head", head, "--ref", ref];
    return (
      ld.orchCommand(rc.a, "scope", args, ["assets", "catalog", "ledger"]) +
      ' --author "$AUTHOR" --author-role "$AUTHOR_ROLE"'
    );
  };
  return collectAuthors(
    { root: rc.pre.repoDir },
    git,
    spend,
    String(slot.base),
    String(slot.head),
    rows,
    {
      env: rc.o.env,
      command,
      includeRebases,
    },
  );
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
  let implementer: string;
  try {
    implementer = rangeImplementer(rc, spend, { base, head });
  } catch (error) {
    if (error instanceof PyValueError) return error.message;
    throw error;
  }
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
  try {
    return rev.pendingCorrection({ a, root, repo, ref, slot, action, select, implementer });
  } catch (error) {
    if (error instanceof PyValueError) return error.message;
    throw error;
  }
}

function eligible(rc: RC, spend: Row, slot: Row, row: Row, receipt: Row, bound: Row) {
  const { names, primary } = authors(rc, spend, slot, false, row);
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
  if (typeof row.repo !== "string" || typeof row.ref !== "string")
    throw new Defer("cap author scope");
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
  if (!["provider", "effort", "model", "implementer"].every((key) => rev.truthy(row[key])))
    throw new PyValueError(
      "restore the bound reviewer's model, provider, effort and author, then rerun land-check",
    );
  const independent = eligible(rc, spend, slot, row, decode(receipt), bound ? decode(bound) : {});
  if (
    !bound ||
    !validBinding(bound, receipt) ||
    !rev.sameRun(bound.get("worker_run"), row.run_id) ||
    ["cycle", "base", "head"].some((k) => slot[k] !== receipt.get(k) || slot[k] !== bound.get(k)) ||
    receipt.get("rung") !== bound.get("requested") ||
    ["provider", "effort"].some((k) => row[k] !== bound.get(k)) ||
    !independent
  )
    throw new PyValueError(
      "restore the original eligible reviewer receipt and rerun review-round --selection " +
        shellQuote(selection),
    );
}
