import { reviewOptions } from "../review/entry.ts";
import { cleanRef, shellQuote } from "../review/node-round-adapters.ts";
import { isEligibleReview, possibleReviewSpend } from "../review/possible-spend.ts";
import { pyTruthy } from "../review/round-adapters.ts";
import { epKey, epOf } from "../review/round-scope.ts";
import { scopedEdges } from "./alias-edges.ts";
import { planEdge, uncertainExternal } from "./alias-plans.ts";
import type { AliasRequest, Subject } from "./alias-request.ts";
import { acquireSubject, aliasRequest, type Context } from "./alias-subject.ts";
import {
  correctionEdge,
  landCheckCommand,
  optStr,
  stop,
  type LandingInputs,
  type LandingStop,
} from "./entry.ts";

type View = ReturnType<typeof possibleReviewSpend>;

function conflictAction(
  request: AliasRequest,
  subject: Subject,
  spent: boolean,
  { replay, emit }: Context,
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

function moveAction(subject: Subject, { source }: Subject["rows"][number], ctx: Context) {
  const path = ctx.assetsPath;
  const [old, now] = [epKey(...epOf(source)) ?? "", epKey(...epOf(subject.request)) ?? ""];
  const entry = `"${old}": "${now}"`;
  const at = "preferences.review.repo_transfers";
  for (const line of [`assets: ${path}`, `location: ${at}`, `  ${entry}`]) ctx.emit(line);
  return `hold landing; if the owner confirms this repository move, add ${entry} under ${at} in ${path} and rerun the original command`;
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

function admission(request: AliasRequest, ctx: Context): LandingStop | undefined {
  const linked = scopedEdges(request);
  const plan = linked && planEdge(request, acquireSubject(request, linked));
  if (plan === undefined) return undefined;
  const { subject } = plan;
  const { a, given, raw } = request;
  const options = reviewOptions({ map: ctx.assets, text: "" }, ctx.targetPolicy);
  const view = possibleReviewSpend(subject, {
    spendLimit: options.max_rounds,
    roundCounting: options.round_counting === "review" ? "review" : "patch",
  });
  const reasons = view.controllingReasons;
  const tag = subject.rows.some((r) => r.reason === "label_conflict" && r.component === "project");
  const end = (action: string): LandingStop => stop(action, a["plan"] !== true ? 3 : tag ? 0 : 1);
  const moved = subject.rows.find((r) => r.reason === "move");
  if (moved !== undefined) return end(moveAction(subject, moved, ctx));
  const proven = raw.startsWith("github.com/") || subject.rows.some((r) => r.relation === "same");
  const target = request.source === "saved" ? (optStr(a, "target") ?? "") : "";
  if (target !== "" && !tag && !proven && view.unresolved.length > 0) {
    const retry = landCheckCommand(given, ["--target", target], ["target", "ref"]);
    return end(`hold landing; retry: ${retry} --ref "$CHANGE_REQUEST_URL"`);
  }
  if (plan.action !== null) return end(plan.action);
  const spent = view.possibleSpend >= view.spendLimit || reasons.includes("cap_decision");
  if (reasons.includes("label_conflict")) return end(conflictAction(request, subject, spent, ctx));
  const correction = needsCorrection(view, subject);
  return correction === true ? end("hold landing; " + correctionEdge(ctx.replay)) : undefined;
}

type History = {
  report: (result: LandingStop, out: Context["emit"]) => boolean;
  conflict: (requested: string) => LandingStop | undefined;
};

/** What the ledger says about a `--repo-name` that is not the checkout's, before any alias. */
export function aliasHistory(pre: LandingInputs, ctx: Context): History {
  let held: LandingStop | undefined;
  return {
    report: (result, out) => {
      if (held === undefined || result !== held) return false;
      (result.rc === 0 ? out : ctx.emit)("action: " + (result.action ?? ""));
      return true;
    },
    conflict: (requested) => {
      const request = ctx.direct === true ? aliasRequest(requested, pre, ctx) : undefined;
      held = request && admission(request, ctx);
      return held;
    },
  };
}
