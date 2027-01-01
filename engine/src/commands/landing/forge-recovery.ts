import { type Entry, isCommitSha, reviewOptions } from "../review/entry.ts";
import { declaredNames, recordedCommits } from "../review/foreign-rows.ts";
import { isEligibleReview, isIssue, linkedIssueRows } from "../review/linked-issue.ts";
import { cleanRef, Defer } from "../review/node-round-adapters.ts";
import { classifySubject, possibleReviewSpend, provenRef } from "../review/possible-spend.ts";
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
  named,
  optStr,
  forgeRef,
  stop,
  type LandArgs,
  type LandingStop,
  type Prepared,
  type PolicyInput,
  type LandingInputs,
  type PolicyFields,
} from "./entry.ts";
import { identity } from "./plan-identity.ts";
import { planRefusal, type PlanContext } from "./plan-overlap.ts";

type Subject = ReturnType<typeof classifySubject>;

function acquireSubject(
  prepared: Prepared,
  repo: string,
  name: string | null,
  ctx: PlanContext,
  entries: readonly Entry[],
  present: Set<string>,
) {
  const { git, aliases, repoDir } = ctx;
  const { item, state } = prepared;
  const raw = forgeRef(item);
  const remotes = git(["remote"]).text.trim().split("\n");
  const fetched = new Set(fetchRepositories(git, remotes).map(([, path]) => path));
  const proof = forgeIdentity({ name: item.repo, item: item.itemId, ref: raw }, fetched, true);
  const ids = new Set<string>();
  const change = { raw, project: repo, base: state.base, head: state.head, aliases };
  const linked = linkedIssueRows(state.linked_issues ?? [], change, entries);
  let historyNeeded = false;
  for (const [, row] of entries) {
    const project = aliasRepo(row.get("repo"), aliases);
    historyNeeded ||= project !== null && project !== repo;
    for (const sha of recordedCommits(row)) ids.add(sha);
  }
  if (ids.size) {
    const out = git(
      ["cat-file", "--batch-check=%(objectname) %(objecttype)"],
      Buffer.from([...ids].join("\n") + "\n"),
    );
    for (const line of out.stdout.split("\n"))
      if (line.endsWith(" commit")) present.add(line.slice(0, -7));
  }
  const history = historyNeeded ? (declaredNames(repoDir, git, state.base) ?? []) : [];
  const base = { branch: state.base_ref, sha: state.base, current: true, name };
  return classifySubject(
    {
      raw,
      requested: repo,
      identity: asPyRow(proof),
      base,
      aliases,
      fetched,
      present,
      history,
      linked,
      live: fetched.has(item.repo),
    },
    entries,
  );
}

function conflictAction(
  a: LandArgs,
  ctx: PlanContext,
  subject: Subject,
  spent: boolean,
  emit: (s: string) => void,
) {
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
    const hold = planRefusal(a, subject.project ?? "", local, {
      ...ctx,
      ownWork: ownWork(subject),
    });
    return typeof hold === "string" ? hold : null;
  } catch (error) {
    // The plan reader cannot establish overlap on incomplete local history.
    if (!(error instanceof Defer)) throw error;
    return null;
  }
}

function needsCorrection(view: ReturnType<typeof possibleReviewSpend>, subject: Subject) {
  const raw = subject.raw;
  const atLimit = view.possibleSpend >= view.spendLimit;
  const unresolved = view.unresolved;
  const projects = new Set(unresolved.map((r) => r.item.project ?? ""));
  const cleaned = cleanRef(raw);
  const inconsistent = unresolved.some((r) => r.blocking && r.item.row.get("ref") !== cleaned);
  const external = unresolved.some(
    ({ item }) =>
      item.component === "authority" ||
      (item.component === "project" && !subject.rows.some((r) => r.relation === "same")),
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

type Input = {
  a: LandArgs;
  replay: LandArgs;
  prepared: Prepared;
  fields: PolicyFields;
  targetPolicy: LandArgs;
  assets: PolicyInput["assets"];
};

function forgeAdmission(
  repo: string,
  input: Input,
  ctx: PlanContext,
  entries: readonly Entry[],
  present: Set<string>,
  emit: (s: string) => void,
): LandingStop | undefined {
  const { a, replay, prepared, fields, targetPolicy, assets } = input;
  const declared = fields["Repo-name"];
  const name = typeof declared === "string" ? declared : null;

  const subject = acquireSubject(prepared, repo, name, ctx, entries, present);
  const options = reviewOptions({ map: assets, text: "" }, targetPolicy);
  const view = possibleReviewSpend(subject, {
    spendLimit: options.max_rounds,
    roundCounting: options.round_counting === "review" ? "review" : "patch",
  });
  const reasons = view.controllingReasons;
  const conflict = reasons.includes("label_conflict");
  const end = (action: string): LandingStop => stop(action, a["plan"] === true && conflict ? 0 : 3);
  if (reasons.includes("move_hold"))
    return end(
      "hold landing; ask the owner to confirm the repository move before retrying on the canonical ref",
    );
  const plan = overlap(a, entries, ctx, subject);
  if (plan !== null) return end(plan);
  if (conflict)
    return end(
      conflictAction(
        replay,
        ctx,
        subject,
        view.possibleSpend >= view.spendLimit || reasons.includes("cap_decision"),
        emit,
      ),
    );
  if (needsCorrection(view, subject)) return end("hold landing; " + correctionEdge(replay));
  return undefined;
}

export function forgeHistory(
  context: () => PlanContext,
  opts: Omit<Input, "prepared" | "fields">,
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
      if (direct !== true || !prepared || !named(opts.a, "adapter")) return undefined;
      if (optStr(opts.replay, "ref") !== forgeRef(prepared.item)) return undefined;
      history.present = new Set<string>();
      const input = {
        ...opts,
        prepared: { item: prepared.item, state: prepared.state },
        fields: li.loaded.identity,
      };
      return forgeAdmission(repo, input, context(), load(), history.present, emit);
    },
  };
  return history;
}
