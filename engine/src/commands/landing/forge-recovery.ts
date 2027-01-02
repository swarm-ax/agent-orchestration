import { reviewOptions } from "../review/entry.ts";
import { cleanRef, shellQuote } from "../review/node-round-adapters.ts";
import { isEligibleReview, possibleReviewSpend } from "../review/possible-spend.ts";
import { pyTruthy } from "../review/round-adapters.ts";
import { scopedEdges } from "./alias-edges.ts";
import { planEdge, uncertainExternal } from "./alias-plans.ts";
import type { AliasRequest, Subject } from "./alias-request.ts";
import { acquireSubject, aliasRequest, type Context, type Inputs } from "./alias-subject.ts";
import { correctionEdge, landCheckCommand, optStr, stop, type LandingStop } from "./entry.ts";

type View = ReturnType<typeof possibleReviewSpend>;

function conflictAction(
  request: AliasRequest,
  { replay }: Inputs,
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
  if (reasons.includes("move_hold"))
    return end(
      "hold landing; ask the owner to confirm the repository move before retrying on the canonical ref",
    );
  const proven = raw.startsWith("github.com/") || subject.rows.some((r) => r.relation === "same");
  const target = request.source === "saved" ? (optStr(a, "target") ?? "") : "";
  if (target !== "" && !tag && !proven && view.unresolved.length > 0) {
    const retry = landCheckCommand(given, ["--target", target], ["target", "ref"]);
    return end(`hold landing; retry: ${retry} --ref "$CHANGE_REQUEST_URL"`);
  }
  if (plan.action !== null) return end(plan.action);
  const spent = view.possibleSpend >= view.spendLimit || reasons.includes("cap_decision");
  if (reasons.includes("label_conflict"))
    return end(conflictAction(request, pre, subject, spent, ctx.emit));
  const correction = needsCorrection(view, subject);
  return correction === true ? end("hold landing; " + correctionEdge(pre.replay)) : undefined;
}

type History = {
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
      const request = ctx.direct === true ? aliasRequest(requested, pre, ctx) : undefined;
      held = request && admission(request, pre, ctx);
      return held;
    },
  };
}
