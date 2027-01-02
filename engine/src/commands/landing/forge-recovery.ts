import { shellQuote } from "../../commands-dispatch/pycompat.ts";
import { presentCommits, reviewOptions } from "../review/entry.ts";
import { committedRepoHistory, recordedCommits } from "../review/foreign-rows.ts";
import { cleanRef } from "../review/node-round-adapters.ts";
import { isEligibleReview, possibleReviewSpend } from "../review/possible-spend.ts";
import { aliasRepo, fetchRepositories, forgeIdentity, pyTruthy } from "../review/round-adapters.ts";
import { asPyRow } from "../review/round-scope.ts";
import { classifySubject } from "../review/subject-identity.ts";
import { scopedEdges } from "./alias-edges.ts";
import { planEdge, uncertainExternal } from "./alias-plans.ts";
import type { AliasRequest, Subject } from "./alias-request.ts";
import { correctionEdge } from "./command.ts";
import {
  forgeRef,
  landCheckCommand,
  named,
  optStr,
  stop,
  type JsonObject,
  type LandArgs,
  type LandingInputs,
  type LandingStop,
} from "./entry.ts";
import { pull } from "./plan-identity.ts";
import type { PlanContext } from "./plan-overlap.ts";

type Inputs = Pick<LandingInputs, "prepared" | "replay" | "loaded">;
type Context = Pick<AliasRequest, "a" | "assets" | "owners"> & {
  readonly targetPolicy: JsonObject;
  readonly planned: () => PlanContext;
  readonly load: () => AliasRequest["entries"];
  readonly emit: (line: string) => void;
};
type View = ReturnType<typeof possibleReviewSpend>;

function sourceOf(a: LandArgs): AliasRequest["source"] {
  if (named(a, "forge_state")) return "saved";
  return named(a, "adapter") ? "live" : "absent";
}

/** The request of a direct land-check, or `undefined` when it names no forge item. */
function aliasRequest(project: string, pre: Inputs, ctx: Context): AliasRequest | undefined {
  const { a, assets, owners } = ctx;
  const { replay, prepared } = pre;
  const raw = optStr(replay, "target") ?? optStr(replay, "ref") ?? "";
  if (prepared && raw !== forgeRef(prepared.item)) return undefined;
  const [, repo = "", itemId] = pull.exec(raw) ?? [];
  const item = prepared?.item ?? (itemId === undefined ? undefined : { repo, itemId });
  if (item === undefined) return undefined;
  const { git, aliases, repoDir, ledger, catalog } = ctx.planned();
  const [base, head] = [optStr(a, "base") ?? "", optStr(a, "head") ?? ""];
  return {
    a,
    given: a["plan"] === true ? replay : a,
    assets,
    source: sourceOf(a),
    raw,
    item,
    project,
    base,
    head,
    tip: prepared && { branch: prepared.state.base_ref, sha: prepared.state.base },
    links: prepared?.state.linked_issues ?? [],
    owners,
    aliases,
    git,
    repoDir,
    ledger,
    catalog,
    entries: ctx.load(),
  };
}

function acquireSubject(
  request: AliasRequest,
  name: string | null,
  linked: ReadonlyMap<number, "same" | "unresolved">,
): Subject {
  const { git, aliases, raw, item, project, tip, entries } = request;
  const remotes = git(["remote"]).text.trim().split("\n");
  const fetched = new Set(fetchRepositories(git, remotes).map(([, path]) => path));
  const read = request.source === "live";
  const proof = forgeIdentity({ name: item.repo, item: item.itemId, ref: raw }, fetched, read);
  const ids = new Set(entries.flatMap(([, row]) => recordedCommits(row)));
  const foreign = entries.some(([, row]) => {
    const own = aliasRepo(row.get("repo"), aliases);
    return own !== null && own !== project;
  });
  const committed = () =>
    committedRepoHistory(request.repoDir, git, tip?.sha ?? null, aliases).committed;
  return classifySubject(
    {
      raw,
      requested: project,
      identity: asPyRow(proof),
      base: { branch: tip?.branch ?? "", sha: tip?.sha ?? request.base, current: true, name },
      aliases,
      fetched,
      present: ids.size > 0 ? presentCommits(git, ids) : new Set<string>(),
      history: foreign ? committed() : [],
      linked,
      live: read && fetched.has(item.repo),
    },
    entries,
  );
}

function conflictAction(
  request: AliasRequest,
  replay: LandArgs,
  subject: Subject,
  spent: boolean,
  emit: Context["emit"],
) {
  const { verified, aliases, raw } = subject;
  if (verified !== undefined) {
    const names = new Set([verified]);
    for (const alias of aliases.keys()) if (aliases.get(alias) === verified) names.add(alias);
    emit("verified projects: " + [...names].sort().map(shellQuote).join(", "));
  }
  const root = shellQuote(optStr(replay, "_repo_spelling") ?? request.repoDir);
  const ref = ' --repo-name "$CANONICAL_PROJECT" --ref ' + shellQuote(raw);
  const ledger = shellQuote(optStr(replay, "ledger") ?? request.ledger);
  const paths = ` --ledger ${ledger} --catalog ${shellQuote(request.catalog)}`;
  if (spent)
    return `hold landing; name the canonical project and run orch.py review-round --cap --repo-dir ${root}${ref}${paths}`;
  const risk = shellQuote(optStr(replay, "risk") ?? "low");
  const range = `--risk ${risk} --base "$REVIEW_BASE" --head "$REVIEW_HEAD"`;
  return `hold landing; run orch.py land-check --repo ${root}${ref} ${range}${paths}`;
}

/** Whether Python would ask to correct an identity. `undefined` keeps main's answer. */
function needsCorrection(view: View, { raw, rows }: Subject): boolean | undefined {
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
  if (atLimit && external && !inconsistent && uncertainExternal(raw) === undefined)
    return undefined;
  if (atLimit && projects.size === 1 && (inconsistent || (eligible && external))) return true;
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

function admission(request: AliasRequest, pre: Inputs, ctx: Context): LandingStop | undefined {
  const linked = scopedEdges(request);
  if (linked === undefined) return undefined;
  const name = optStr(pre.loaded.identity, "Repo-name") ?? null;
  const plan = planEdge(request, acquireSubject(request, name, linked));
  if (plan === undefined) return undefined;
  const { subject } = plan;
  const { a, given, raw } = request;
  const options = reviewOptions({ map: ctx.assets, text: "" }, ctx.targetPolicy);
  const view = possibleReviewSpend(subject, {
    spendLimit: options.max_rounds,
    roundCounting: options.round_counting === "review" ? "review" : "patch",
  });
  const reasons = view.controllingReasons;
  // A hold of a plan alone is not a label conflict for `--plan`.
  const tag = subject.rows.some((r) => r.reason === "label_conflict" && r.component === "project");
  const end = (action: string): LandingStop => stop(action, a["plan"] !== true ? 3 : tag ? 0 : 1);
  if (reasons.includes("move_hold"))
    return end(
      "hold landing; ask the owner to confirm the repository move before retrying on the canonical ref",
    );
  const proven = raw.startsWith("github.com/") || subject.rows.some((r) => r.relation === "same");
  const target = optStr(a, "target") ?? "";
  if (
    request.source === "saved" &&
    target !== "" &&
    !tag &&
    !proven &&
    view.unresolved.length > 0
  ) {
    const retry = landCheckCommand(given, ["--target", target], ["target", "ref"]);
    return end(`hold landing; retry: ${retry} --ref "$CHANGE_REQUEST_URL"`);
  }
  if (plan.action !== null) return end(plan.action);
  const spent = view.possibleSpend >= view.spendLimit || reasons.includes("cap_decision");
  if (reasons.includes("label_conflict"))
    return end(conflictAction(request, pre.replay, subject, spent, ctx.emit));
  const correction = needsCorrection(view, subject);
  return correction === true ? end("hold landing; " + correctionEdge(pre.replay)) : undefined;
}

type History = {
  /** Prints a hold of `conflict`, which writes no gate. */
  report: (result: LandingStop, out: Context["emit"]) => boolean;
  conflict: (requested: string) => LandingStop | undefined;
};

/** What the ledger says about a `--repo-name` that is not the checkout's, before any alias. */
export function aliasHistory(pre: Inputs, ctx: Context): History {
  let held: LandingStop | undefined;
  return {
    report: (result, out) => {
      if (held === undefined || result !== held) return false;
      (result.rc === 0 ? out : ctx.emit)("action: " + (result.action ?? ""));
      return true;
    },
    conflict: (requested) => {
      const request = aliasRequest(requested, pre, ctx);
      held = request && admission(request, pre, ctx);
      return held;
    },
  };
}
