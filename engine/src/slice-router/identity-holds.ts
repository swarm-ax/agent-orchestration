/**
 * Without Python a defer about a retired feature has no one to answer it, so it becomes a hold that
 * names the next command (exit 3, nothing written). Every other defer stays a defer: a route the
 * engine has not ported is never reported as a hold.
 */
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

const TRANSFERS = new Set([
  "repository transfers",
  "repo_transfers needs Python",
  "cap repository transfer",
  "preferences.review.repo_transfers requires Python",
]);

/** The refusal of the retired identity correction flow, which only `land-check` raises. */
const CORRECTION = "landing identity correction";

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

function correctionEdge(argv: readonly string[], at: At): string {
  const own = argv[0] === "land-check" ? landArgs(argv, at) : undefined;
  const retry =
    own === undefined
      ? "--repo-name NAME"
      : `--repo-name by running ${landCheckCommand(own, argv.includes("--plan") ? ["--plan"] : [], ["repo_name"])} --repo-name "$CANONICAL_PROJECT"`;
  return `cannot prove which project owns this ref; pass ${retry}, map the project in ${ALIASES}, or record a fresh review on the canonical ref`;
}

/** The action for a retired-feature defer of `argv`, or `undefined` when it is about anything else. */
function retiredAction(argv: readonly string[], reason: string, at: At): string | undefined {
  const lead = HOLDS[argv[0] ?? ""];
  if (lead === undefined) return undefined;
  if (TRANSFERS.has(reason))
    return `${lead}move preferences.review.repo_transfers to ${ALIASES} in the assets file, remove repo_transfers and repeat the command`;
  return reason === CORRECTION ? lead + correctionEdge(argv, at) : undefined;
}

/** `dispatch`, holding on retired-feature defers when Python is not allowed. */
export function holdingIdentity(dispatch: Dispatch): Dispatch {
  return (command, argv, ctx, policyHarness) => {
    if (ctx.route.allowPython !== false) return dispatch(command, argv, ctx, policyHarness);
    const result = runWithoutPython(() => dispatch(command, argv, ctx, policyHarness));
    const full = [command, ...argv];
    // A defer after a write stays one: the write guard reports it.
    if (result.status !== "defer" || writeGuard(full) !== undefined) return result;
    const at = { cwd: ctx.cwd, env: ctx.route.env, globalHarness: ctx.route.globalHarness };
    const action = retiredAction(full, result.reason, at);
    if (action === undefined) return result;
    return { status: "handled", exitCode: 3, stdout: `action: ${action}\n`, stderr: "" };
  };
}
