/**
 * Without Python an identity admission defer has no one to answer it, so it becomes a hold that names
 * the next command (exit 3, nothing written). With Python allowed every defer is returned as it is.
 */
import { isPrintable, shellQuote } from "../commands-dispatch/pycompat.ts";
import { landCheckCommand, type LandArgs } from "../commands/landing/command.ts";
import { parseLandCheck } from "../commands/shared/namespace.ts";
import { runWithoutPython } from "../commands/shared/standalone.ts";
import type { Dispatch } from "./wire.ts";
import { writeGuard } from "./wrote.ts";

const HOLDS: Readonly<Record<string, string>> = {
  "land-check": "hold landing; ",
  "review-round": "hold review-round; ",
  select: "hold selection; ",
  "dispatch-check": "hold dispatch; ",
};

const PLAN_MOVES = "a local plan may move its rounds here";

const TRANSFERS = new Set([
  "repository transfers",
  "repo_transfers needs Python",
  "cap repository transfer",
  "preferences.review.repo_transfers requires Python",
]);

/** The defers that mean the engine cannot prove which project or item a row or receipt belongs to. */
const IDENTITY = new Set([
  // land-check
  "repo",
  "missing repo",
  "scope event",
  "unverified ref identity",
  "complex ref",
  "review-cap label",
  "alt-unbound-dirty",
  "legacy project identity",
  "qualified legacy identity",
  "legacy URL identity",
  "normalized legacy owner",
  "flattened review-only forge ref",
  "review-only forge ref differs from origin",
  "plan transfer ledger identity",
  "plan transfer live identity",
  // The unnamed-project admission of #618 LA-1.
  "landing identity correction",
  "verified landing project",
  "land-check --plan unverified identity",
  // review-round
  "cross-project ref requires Python admission",
  "local ref collision",
  "unverified review history",
  "ref_identity collision needs Python",
  "legacy ref collision needs Python",
  "non-local ref_identity needs Python",
  "mixed review ref spellings",
  // select and dispatch-check
  "self-selection identity needs Python",
  "other rows name the pull request",
  "other rows name the requested item",
  "two spellings of the ref",
  "unverified receipt",
  "shorthand receipt identity needs Python",
  "the receipt names another ref",
  "the receipt is for another repository",
  "no remote proves the ref",
  "repo name",
]);

const ALIASES = "preferences.ledger.repo_aliases";

type At = {
  globalHarness?: string | undefined;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
};

function landArgs(argv: readonly string[], at: At): LandArgs | undefined {
  const parsed = parseLandCheck(argv, {
    cwd: at.cwd,
    home: at.env.HOME,
    globalHarness: at.globalHarness,
  });
  return parsed.status === "ok" ? parsed.namespace : undefined;
}

/** The `land-check` that records a local plan's move, from this call's own arguments when it is one. */
function planAction(argv: readonly string[], noted: string, at: At): string {
  // A label is ledger text: one that could break the action's line is not repeated.
  const label = isPrintable(noted) ? noted : "";
  const own = argv[0] === "land-check" ? landArgs(argv, at) : undefined;
  const given = own?.["target"];
  const target = typeof given === "string" ? given : "HOST/REPO#NUMBER";
  const call: LandArgs = {
    ...(own ?? { risk: "RISK" }),
    ref: target,
    target,
    adapter: own?.["adapter"] ?? "github",
    forge_state: undefined,
    plan_ref: label === "" ? "LOCAL_PLAN_LABEL" : label,
  };
  const named = label === "" ? "a local plan" : "local plan " + shellQuote(label);
  return named + " may own rounds on this range; run " + landCheckCommand(call);
}

function identityEdge(argv: readonly string[], at: At): string {
  const canonical = "record a fresh review on the canonical ref";
  const lead = "cannot prove which project owns this ref; ";
  if (argv[0] === "dispatch-check")
    return `${lead}map the project in ${ALIASES}, or rerun select on the canonical ref`;
  if (argv[0] === "select")
    return `${lead}pass --repo NAME, map the project in ${ALIASES}, or ${canonical}`;
  const own = argv[0] === "land-check" ? landArgs(argv, at) : undefined;
  const retry =
    own === undefined
      ? "--repo-name NAME"
      : `--repo-name by running ${landCheckCommand(own, argv.includes("--plan") ? ["--plan"] : [], ["repo_name"])} --repo-name "$CANONICAL_PROJECT"`;
  return `${lead}pass ${retry}, map the project in ${ALIASES}, or ${canonical}`;
}

/** The action for an identity defer of `argv`, or `undefined` when the defer is about something else. */
function identityAction(
  argv: readonly string[],
  reason: string,
  plan: string | undefined,
  at: At,
): string | undefined {
  const lead = HOLDS[argv[0] ?? ""];
  if (lead === undefined) return undefined;
  if (plan !== undefined || reason === "local plan" || reason === PLAN_MOVES)
    return lead + planAction(argv, plan ?? "", at);
  if (TRANSFERS.has(reason))
    return `${lead}move preferences.review.repo_transfers to ${ALIASES} in the assets file, remove repo_transfers and repeat the command`;
  // H4 needs the range and lineage projection. Its absence proves no identity conflict.
  if (reason === "unnamed landing range evidence") return undefined;
  if (IDENTITY.has(reason) || reason.startsWith("unnamed landing "))
    return lead + identityEdge(argv, at);
  return undefined;
}

/** `dispatch`, holding on identity defers when Python is not allowed. */
export function holdingIdentity(dispatch: Dispatch): Dispatch {
  return (command, argv, ctx, policyHarness) => {
    if (ctx.route.allowPython !== false) return dispatch(command, argv, ctx, policyHarness);
    const { result, plan } = runWithoutPython(() => dispatch(command, argv, ctx, policyHarness));
    const full = [command, ...argv];
    // A defer after a write stays one: the write guard reports it.
    if (result.status !== "defer" || writeGuard(full) !== undefined) return result;
    const at = { cwd: ctx.cwd, env: ctx.route.env, globalHarness: ctx.route.globalHarness };
    const action = identityAction(full, result.reason, plan, at);
    if (action === undefined) return result;
    return { status: "handled", exitCode: 3, stdout: `action: ${action}\n`, stderr: "" };
  };
}
