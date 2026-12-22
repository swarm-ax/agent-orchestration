// `_check_landing_target` (orch_landing_check.py): hold a landing whose target branch moved past the
// reviewed head, with the command that brings the branch up to date. The stale-base renderers live here
// too, so the merge chain (B5c, B5d) and the cap recovery (B5h) import them instead of copying them.
import { shellQuote } from "../../commands-dispatch/pycompat.ts";
import { preference } from "../../core/assets.ts";
import { GIT_TIMEOUT_CODE } from "../../core/git-exec.ts";
import type { YamlMap } from "../../core/yaml.ts";
import type { Git } from "../review/refs.ts";
import { Defer } from "../review/report-text.ts";
import { landCheckCommand, optStr, usesLandingForge } from "./command.ts";
import type { LandArgs } from "./command.ts";
import type { Json, JsonObject, MergedResultCheck, Reminder } from "./ports.ts";
import { HOLD, hold } from "./stop.ts";
import type { LandingStop } from "./stop.ts";

const join = (argv: readonly string[]): string => argv.map(shellQuote).join(" ");
const EXPIRED = HOLD + "wait-checks budget expired";
const STALE = HOLD + "target moved since the branch base; ";

/** The capped fix range `cap_final` names (`orch_review_cap`). */
export type FinalRange = { readonly base: string; readonly head: string };

/** `rebase_stale_action` (orch_review_cap_report.py): rebase the capped fix onto the moved target. */
export function rebaseStaleAction(
  a: LandArgs,
  root: string,
  final: FinalRange,
  tip: string,
): string {
  const git = ["git", "-C", root];
  const check = join([...git, "rev-parse", "HEAD"]);
  const command = join([...git, "rebase", "--onto", tip, final.base]);
  const retry = landCheckCommand(a, ["--base", tip], ["base", "head"]);
  return `run test "$(${check})" = ${final.head} && ${command} && ${retry} --head "$(${check})"`;
}

/** `_update_stale_base_command` (orch_merge_review.py): merge the target into the branch and recheck. */
export function updateStaleBaseCommand(
  a: LandArgs,
  repoDir: string,
  ref: string,
  base: string,
  head: string,
): string {
  const git = ["git", "-C", repoDir];
  const verify = join([...git, "rev-parse", "HEAD"]);
  const update = join([...git, "merge", "--no-edit", "--no-ff", base]);
  const risk = optStr(a, "risk");
  if (risk === undefined) throw new Defer("land-check without --risk");
  const args = ["--repo", repoDir, "--ref", ref, "--risk", risk];
  const omit = ["repo", "ref", "risk", "base", "head", "now"];
  if (!usesLandingForge(a)) args.push("--base", base);
  const receipt = optStr(a, "receipt");
  if (receipt !== undefined && receipt !== "") {
    args.push("--write-receipt", receipt);
    omit.push("receipt", "operation");
  }
  const retry = landCheckCommand(a, args, omit);
  return (
    `on the branch at ${head}, run test "$(${verify})" = ${head} ` +
    `&& ${update} && ${join([...git, "push"])} && ${retry}`
  );
}

/** `_plan_command` (orch_review_plan.py). */
export function planCommand(a: LandArgs): string {
  const receipt = optStr(a, "receipt");
  if (receipt === undefined || receipt === "") return landCheckCommand(a, ["--plan"]);
  return landCheckCommand(a, ["--plan", "--write-receipt", receipt], ["operation", "receipt"]);
}

/** `review_advisory`'s inline plan: the advice's steps, then the plan command to replan or when none. */
export function planReminder(a: LandArgs, steps: readonly string[] = [], replan = false): Reminder {
  const produce = () => {
    const commands = replan || steps.length === 0 ? [...steps, planCommand(a)] : steps;
    return ["review plan:", ...commands.map((command, index) => `${index + 1}. ${command}`)];
  };
  return { prefix: "", produce };
}

export type TargetCheckInput = {
  /** The gate's namespace after the preflight; `replay` is the one the plan reminder reruns. */
  readonly a: LandArgs;
  readonly replay: LandArgs;
  readonly repoDir: string;
  /** `preflight.target_tip`: admit set it. */
  readonly tip: string;
  readonly localRemote: string | null;
  /** The reviewed head. */
  readonly head: string;
  readonly queue: boolean;
  readonly targetPolicy: JsonObject;
  readonly ref: string;
  readonly assets: YamlMap;
  readonly capRecovery?: string | null | undefined;
  readonly capFinal?: FinalRange | null | undefined;
  /** Reads `repoDir`; `--no-replace-objects` is the port's. */
  readonly git: Git;
  /** `time.monotonic()`, the clock of `a._wait_checks_deadline`. */
  readonly clock: () => number;
  readonly mergedResult: MergedResultCheck;
  readonly defer: (reminder: Reminder) => void;
};

function fetchReminder(input: TargetCheckInput): Reminder {
  const produce = () => {
    const remote = input.localRemote;
    if (
      remote === null ||
      remote === "" ||
      input.git(["remote", "get-url", "--", remote]).code !== 0
    )
      return null;
    return `run git fetch ${shellQuote(remote)} immediately before land-check to verify the current target`;
  };
  return { prefix: "advisory: ", produce };
}

/** A parsed `Merged-result check` or `Merged-result env`: absent or null reads as none. */
function strings(value: Json | undefined, name: string): readonly string[] {
  if (value === undefined || value === null) return [];
  if (Array.isArray(value) && value.every((entry) => typeof entry === "string")) return value;
  throw new Defer(`invalid ${name}`);
}

/** `_merged_result_check` over a nonempty command; an unparsed env would make Python fail. */
function mergedResultPasses(
  input: TargetCheckInput,
  command: readonly string[],
  deadline: number | null,
): boolean {
  const configured = input.targetPolicy["Merged-result env"];
  if (configured === null) throw new Defer("invalid Merged-result env");
  const env = strings(configured, "Merged-result env");
  const { repoDir: root, tip, head } = input;
  return input.mergedResult.run({ root, tip, head, command, env, deadline });
}

function waitDeadline(a: LandArgs): number | null {
  const value = a["_wait_checks_deadline"];
  if (value === undefined || value === null) return null;
  if (typeof value !== "number") throw new Defer("wait-checks deadline");
  return value;
}

/** `_check_landing_target`: a `stale-base` or `checks-pending` hold, or undefined to continue. */
export function checkLandingTarget(input: TargetCheckInput): LandingStop | undefined {
  input.defer(fetchReminder(input));
  const { a, tip, head } = input;
  if (tip === head) return undefined;
  const deadline = waitDeadline(a);
  if (deadline !== null && deadline - input.clock() <= 0) return hold("checks-pending", EXPIRED);
  const rc = input.git(["merge-base", "--is-ancestor", tip, head]).code;
  if (rc === GIT_TIMEOUT_CODE && deadline !== null) return hold("checks-pending", EXPIRED);
  if (rc === 0) return undefined;
  const command = strings(input.targetPolicy["Merged-result check"], "Merged-result check");
  if (input.queue && command.length === 0) return undefined;
  if (command.length > 0 && mergedResultPasses(input, command, deadline)) return undefined;
  const final = input.capFinal;
  const recovery = final ? rebaseStaleAction(a, input.repoDir, final, tip) : input.capRecovery;
  if (typeof recovery === "string" && recovery !== "") return hold("stale-base", STALE + recovery);
  const update = updateStaleBaseCommand(a, input.repoDir, input.ref, tip, head);
  if (preference(input.assets, "review.chain_plan") === "advisory")
    input.defer(planReminder(input.replay));
  return hold("stale-base", STALE + update);
}
