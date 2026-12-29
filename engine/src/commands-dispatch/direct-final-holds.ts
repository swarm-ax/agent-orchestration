// Direct `--final-review` holds: non-reviewer roles (cap hold) and missing worker turn retry.
import { orchCommand } from "../commands/landing/command.ts";
import type { PyObject } from "../commands/landing/forge/py-json.ts";
import { capAction } from "../commands/review/report-lines.ts";
import type { directInput } from "./direct-input.ts";
import {
  action,
  deferNow,
  type DispatchEnv,
  type DispatchResult,
  flagValue,
  handled,
  type readArgs,
} from "./result.ts";
import { finalRounds } from "./verdict-final-bound.ts";
import { finalRange, requireKeptBase } from "./verdict-final.ts";
import { budgetOptions, ON_CAP, reviewCapHold } from "./verdict-holds.ts";
export { budgetOptions, reviewCapHold };
import { callOptions } from "./verdict-implementer-range.ts";
import { scanItem } from "./verdict-state.ts";

type Args = ReturnType<typeof readArgs>;

const nonempty = (value: string | undefined): string | undefined =>
  value === "" ? undefined : value;

const nonemptyString = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;

function capDecision(
  caps: readonly PyObject[],
  fallback: unknown,
): {
  decision: PyObject | undefined;
  effective: unknown;
} {
  const closeCap = caps.find((row) => row.get("decision") === "close-and-redesign");
  const v1Cap = [...caps].reverse().find((row) => row.has("cap_v1"));
  const decision = closeCap ?? v1Cap ?? caps.at(-1);
  const raw = decision?.get("decision");
  if (raw !== undefined && raw !== null && typeof raw !== "string") deferNow("cap decision");
  return { decision, effective: nonemptyString(raw) ?? fallback };
}

/** `orch_review_cap.dispatch_hold` when `--final-review` is called with a non-reviewer role. */
export function nonReviewerFinalHold(
  { args, assets, ref, repo, subject, view, ancestry }: ReturnType<typeof directInput>,
  env: DispatchEnv,
): DispatchResult {
  const range = finalRange(args);
  if (range !== undefined) requireKeptBase(range.base, range.head, env);
  const budget = budgetOptions(assets, env);
  if (!ON_CAP.has(budget.on_cap)) deferNow("on_cap needs Python");
  const caps: PyObject[] = [];
  const { rounds, round, other } = scanItem(
    args.flags,
    view.entries.map(({ row, text }) => ({ row, text })),
    false,
    subject,
    caps,
    true,
  );
  if (round || other) deferNow("review history");
  finalRounds(rounds, { repo, ref }, budget);
  const { decision, effective } = capDecision(caps, budget.on_cap);
  const canonical =
    nonemptyString(decision?.get("ref")) ?? nonemptyString(rounds.at(-1)?.get("ref")) ?? ref;
  if (!ancestry.unchanged()) deferNow("Git ancestry changed during dispatch-check");
  const command = capAction(
    callOptions(args),
    canonical,
    repo,
    { on_cap: effective },
    args.flags.has("--repo-dir") ? env.repoRoot : undefined,
  );
  return handled(3, [action(command)]);
}

/** `orch_review_cap.dispatch_hold` retry action when a final review has no worker turn. */
export function missingFinalTurnAction(args: Args, ref: string): string {
  const call = {
    ref,
    current_harness: flagValue(args, "--harness"),
    selection: nonempty(flagValue(args, "--selection")),
    expected: nonempty(flagValue(args, "--expected")),
    assets: nonempty(flagValue(args, "--assets")),
    ledger: nonempty(flagValue(args, "--ledger")),
  };
  const retry = orchCommand(
    call,
    "dispatch-check",
    ["--final-review", "--ref", ref, "--role", "reviewer"],
    ["selection", "expected", "assets", "ledger"],
  );
  return `run ${retry} --worker-run "$REVIEW_RUN_ID"`;
}
