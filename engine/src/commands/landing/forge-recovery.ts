import { type Entry, isCommitSha, presentCommits, reviewOptions } from "../review/entry.ts";
import { declaredNames, recordedCommits } from "../review/foreign-rows.ts";
import { isEligibleReview, isIssue, linkedIssueRows } from "../review/linked-issue.ts";
import { cleanRef, Defer } from "../review/node-round-adapters.ts";
import { classifySubject, possibleReviewSpend, provenRef, tied } from "../review/possible-spend.ts";
import {
  shellQuote,
  forgeIdentity,
  pyTruthy,
  fetchRepositories,
  aliasRepo,
} from "../review/round-adapters.ts";
import { asPyRow } from "../review/round-scope.ts";
import {
  correctionEdge,
  landCheckCommand,
  named,
  optStr,
  forgeRef,
  stop,
  type LandArgs,
  type LandingStop,
  type Prepared,
  type PolicyInput,
  type LandingInputs,
} from "./entry.ts";
import { identity, pull } from "./plan-identity.ts";
import { planRefusal, type Local, type PlanContext } from "./plan-overlap.ts";

type Subject = ReturnType<typeof classifySubject>;
type Options = Record<"a" | "replay" | "targetPolicy", LandArgs> & Pick<PolicyInput, "assets">;
type Range = Pick<Prepared["state"], "base" | "head" | "base_ref" | "linked_issues">;
type Input = Options &
  Record<"raw" | "base" | "head" | "base_ref", string> & {
    item: Prepared["item"];
    links: readonly string[];
    fields: LandingInputs["loaded"]["identity"];
    present: Set<string>;
    emit: (line: string) => void;
  };

function acquireSubject(repo: string, input: Input, ctx: PlanContext, entries: readonly Entry[]) {
  const { git, aliases, repoDir } = ctx;
  const { raw, item, base, base_ref: branch, present } = input;
  const remotes = git(["remote"]).text.trim().split("\n");
  const fetched = new Set(fetchRepositories(git, remotes).map(([, path]) => path));
  const read = named(input.a, "adapter");
  const proof = forgeIdentity({ name: item.repo, item: item.itemId, ref: raw }, fetched, read);
  const ids = new Set<string>();
  const linked = linkedIssueRows(input, repo, aliases, entries);
  let historyNeeded = false;
  for (const [, row] of entries) {
    const project = aliasRepo(row.get("repo"), aliases);
    historyNeeded ||= project !== null && project !== repo;
    for (const sha of recordedCommits(row)) ids.add(sha);
  }
  if (ids.size) for (const sha of presentCommits(git, ids)) present.add(sha);
  const history = historyNeeded ? (declaredNames(repoDir, git, base) ?? []) : [];
  const tip = { branch, sha: base, current: true, name: optStr(input.fields, "Repo-name") ?? null };
  const request = { raw, requested: repo, identity: asPyRow(proof), base: tip, aliases };
  const live = read && fetched.has(item.repo);
  return classifySubject({ ...request, fetched, present, history, linked, live }, entries);
}

function conflictAction(input: Input, ctx: PlanContext, subject: Subject, spent: boolean) {
  const { replay: a, emit } = input;
  const { verified, aliases, raw } = subject;
  if (verified !== undefined) {
    const names = new Set([verified]);
    for (const alias of aliases.keys()) if (aliases.get(alias) === verified) names.add(alias);
    emit("verified projects: " + [...names].sort().map(shellQuote).join(", "));
  }
  const root = shellQuote(optStr(a, "_repo_spelling") ?? ctx.repoDir);
  const ref = ' --repo-name "$CANONICAL_PROJECT" --ref ' + shellQuote(raw);
  const ledger = shellQuote(optStr(a, "ledger") ?? ctx.ledger);
  const paths = ` --ledger ${ledger} --catalog ${shellQuote(ctx.catalog)}`;
  if (spent)
    return `hold landing; name the canonical project and run orch.py review-round --cap --repo-dir ${root}${ref}${paths}`;
  const risk = shellQuote(optStr(a, "risk") ?? "low");
  const range = `--risk ${risk} --base "$REVIEW_BASE" --head "$REVIEW_HEAD"`;
  return `hold landing; run orch.py land-check --repo ${root}${ref} ${range}${paths}`;
}

/** The range of a row, or `undefined` for one Python's plan index skips. */
function rangeOf(row: Entry[1]) {
  const [base, head] = [row.get("base"), row.get("head")];
  if (typeof base !== "string" || typeof head !== "string") return undefined;
  return isCommitSha(base) && isCommitSha(head) ? { base, head } : undefined;
}

/** Work already recorded for this PR: `_plan_same_forge_request`. */
function ownWork({ raw, project, rows }: Subject) {
  const split = !raw.startsWith("github.com/");
  return rows.flatMap(({ row, source, project: own, position }) => {
    const range = rangeOf(row);
    const other = own !== project || provenRef(source) !== raw || (split && isIssue(source));
    if (own === undefined || other || row.get("event") !== "implementation") return [];
    return range === undefined ? [] : [{ project: own, position, ...range }];
  });
}

/** Python holds the rows of every reviewed plan when it cannot tell which one the PR carries. */
function holdPlans(subject: Subject, plans: readonly Local[], target: string): Subject {
  const rows = subject.rows.map((r) => {
    const [id, base] = [identity(r.row, target), r.row.get("base")];
    if (id.kind !== "local") return r;
    const every = r.row.get("event") === "review-cap" && !pyTruthy(base);
    const own = plans.filter((p) => p.label === id.label && p.project === r.project);
    return own.some((p) => every || p.base === base) ? { ...r, ...tied } : r;
  });
  return { ...subject, rows };
}

function overlap(a: LandArgs, entries: readonly Entry[], ctx: PlanContext, subject: Subject) {
  const target = optStr(a, "target") ?? "";
  const local = entries.filter(
    ([, row]) =>
      (row.get("event") === "implementation" || row.get("event") === "review-round") &&
      identity(row, target).kind === "local" &&
      aliasRepo(row.get("repo"), ctx.aliases) !== null &&
      rangeOf(row) !== undefined,
  );
  if (!named(a, "plan_ref") && !local.some(([, r]) => r.get("event") === "implementation"))
    return null;
  try {
    const own = { ...ctx, ownWork: ownWork(subject) };
    const hold = planRefusal(a, subject.project ?? "", local, own);
    return typeof hold === "string" ? hold : null;
  } catch (error) {
    // The plan reader cannot establish overlap on incomplete local history.
    if (!(error instanceof Defer)) throw error;
    return null;
  }
}

function needsCorrection(view: ReturnType<typeof possibleReviewSpend>, subject: Subject) {
  const { raw, rows } = subject;
  const { unresolved, possibleSpend, spendLimit } = view;
  const atLimit = possibleSpend >= spendLimit;
  const projects = new Set(unresolved.map((r) => r.item.project ?? ""));
  const cleaned = cleanRef(raw);
  const inconsistent = unresolved.some((r) => r.blocking && r.item.row.get("ref") !== cleaned);
  const proven = rows.some((r) => r.relation === "same");
  const external = unresolved.some(
    ({ item: { component: c } }) => c === "authority" || (c === "project" && !proven),
  );
  const eligible = unresolved.some(({ item }) => isEligibleReview(item.row));
  if (atLimit && projects.size === 1 && (eligible || inconsistent) && (external || inconsistent))
    return true;
  return unresolved.some(({ item, event, cap, blocking }) => {
    const exact =
      item.row.get("ref") === raw &&
      !item.denyOnly &&
      item.component !== "route" &&
      !item.prefix &&
      !view.conflictingDigests.has(item.digest);
    return (
      !exact &&
      (atLimit ||
        blocking ||
        cap ||
        event === "review-cap" ||
        ["pin", "pinned", "disputed_authorship", "author_conflict"].some((k) =>
          pyTruthy(item.row.get(k)),
        ))
    );
  });
}

/** A PR or issue number named without a forge read, at the checkout's range. */
function unreadPull(raw: string, a: LandArgs): { item: Input["item"]; state: Range } | undefined {
  const [, repo = "", itemId] = pull.exec(raw) ?? [];
  const [base, head] = [optStr(a, "base") ?? "", optStr(a, "head") ?? ""];
  if (itemId === undefined) return undefined;
  return { item: { repo, itemId }, state: { base, head, base_ref: "" } };
}

function forgeAdmission(repo: string, input: Input, ctx: PlanContext, entries: readonly Entry[]) {
  const { a, replay, targetPolicy, assets } = input;
  let subject = acquireSubject(repo, input, ctx, entries);
  const options = reviewOptions({ map: assets, text: "" }, targetPolicy);
  const plans: Local[] = [];
  const given = a["plan"] === true ? replay : a;
  const request = { given, raw: input.raw, live: named(a, "adapter") };
  const plan = overlap(a, entries, { ...ctx, plans, request }, subject);
  const target = optStr(a, "target") ?? "";
  if (plan !== null || plans.length > 1) subject = holdPlans(subject, plans, target);
  const view = possibleReviewSpend(subject, {
    spendLimit: options.max_rounds,
    roundCounting: options.round_counting === "review" ? "review" : "patch",
  });
  const reasons = view.controllingReasons;
  const conflict = reasons.includes("label_conflict");
  // A hold of a plan alone is not a label conflict for `--plan`.
  const tag = subject.rows.some((r) => r.reason === "label_conflict" && r.component === "project");
  const end = (action: string): LandingStop => stop(action, a["plan"] === true && tag ? 0 : 3);
  if (reasons.includes("move_hold"))
    return end(
      "hold landing; ask the owner to confirm the repository move before retrying on the canonical ref",
    );
  // Python asks for the change request URL when a saved forge state proves no review.
  const proven =
    input.raw.startsWith("github.com/") || subject.rows.some((r) => r.relation === "same");
  if (named(a, "forge_state") && target !== "" && !tag && !proven && view.unresolved.length > 0) {
    const retry = landCheckCommand(given, ["--target", target], ["target", "ref"]);
    return end(`hold landing; retry: ${retry} --ref "$CHANGE_REQUEST_URL"`);
  }
  if (plan !== null) return end(plan);
  const spent = view.possibleSpend >= view.spendLimit || reasons.includes("cap_decision");
  if (conflict) return end(conflictAction(input, ctx, subject, spent));
  if (needsCorrection(view, subject)) return end("hold landing; " + correctionEdge(replay));
  return undefined;
}

export function forgeHistory(
  context: () => PlanContext,
  opts: Options,
  pre: { prepared: Prepared | null; li: LandingInputs },
  direct: boolean | undefined,
  load: () => readonly Entry[],
  emit: (line: string) => void,
): {
  report: (result: LandingStop, out: (line: string) => void) => boolean;
  present: Set<string> | undefined;
  conflict: (repo: string) => LandingStop | undefined;
} {
  const { prepared, li } = pre;
  const history = {
    present: undefined as Set<string> | undefined,
    report: (result: LandingStop, out: (line: string) => void) => {
      if (!history.present || result.lastReason !== null || result.action === null) return false;
      (result.rc === 0 ? out : emit)("action: " + result.action);
      return true;
    },
    conflict: (repo: string) => {
      const raw = optStr(opts.replay, "target") ?? optStr(opts.replay, "ref") ?? "";
      const own = direct === true ? (prepared ?? unreadPull(raw, opts.a)) : undefined;
      if (!own || (prepared && raw !== forgeRef(prepared.item))) return undefined;
      const present = (history.present = new Set<string>());
      const { base, head, base_ref, linked_issues: links = [] } = own.state;
      const range = { raw, base, head, base_ref, links, item: own.item };
      const input = { ...opts, ...range, present, emit, fields: li.loaded.identity };
      return forgeAdmission(repo, input, context(), load());
    },
  };
  return history;
}
