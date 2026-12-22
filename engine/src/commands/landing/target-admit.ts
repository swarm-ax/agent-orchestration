// `orch_gate_target.admit` (X2): land-check holds until the target is a fetched, known tip that contains
// the review base. select and review-round never call it, so they never hold on target facts.
import { shellQuote } from "../../commands-dispatch/pycompat.ts";
import { truthy } from "../review/projection.ts";
import type { Git } from "../review/refs.ts";
import { Defer } from "../review/report-text.ts";
import { landCheckCommand, optStr } from "./command.ts";
import type { LandArgs } from "./command.ts";
import type { Target } from "./ports.ts";
import { HOLD, hold, LandingError } from "./stop.ts";
import type { LandingStop } from "./stop.ts";

const REVIEW_HEAD = '"${REVIEW_HEAD:?set REVIEW_HEAD to the reviewed commit SHA}"';
const ADAPTER = "rerun with --adapter github to read the live base branch";
const UNKNOWN = "target-tip-unknown";
/** Python's `len("action: " + action) > 350`, in code points. */
const long = (action: string) => Array.from(`action: ${action}`).length > 350;
const named = (value: string | null) => value ?? "None";

export type AdmitInput = {
  readonly a: LandArgs;
  readonly target: Target;
  /** The namespace the retry reruns. */
  readonly replay: LandArgs;
  readonly repoDir: string;
  /** Reads `repoDir`. */
  readonly git: Git;
  readonly emit: (line: string) => void;
};

/** `_hold_steps`: the retry runs only after its setup succeeds; long commands get their own lines. */
export function holdSteps(
  emit: (line: string) => void,
  reason: string,
  setup: string,
  retry: string,
  ask = "",
): LandingStop {
  const lead = `${HOLD}${reason}; ` + (ask === "" ? "" : `${ask}, then `);
  const action = lead + "run " + (setup === "" ? retry : `${setup} && ${retry}`);
  if (!long(action)) return hold(UNKNOWN, action);
  if (setup !== "") emit(`setup: ${setup}`);
  emit(`retry: ${retry}`);
  const steps =
    setup === ""
      ? "run the retry command above"
      : "run the setup command above and, only if it succeeds, the retry command above";
  return hold(UNKNOWN, lead + steps);
}

/** Fresh, and not moved unless land-check fetched the tip itself or the queue pinned it. */
function admitted(a: LandArgs, target: Target): boolean {
  if (!target.fresh) return false;
  if (!target.moved) return true;
  const fetched = a["_auto_fetched_commits"] === undefined ? [] : a["_auto_fetched_commits"];
  if (!Array.isArray(fetched) || !fetched.every((sha) => typeof sha === "string"))
    throw new Defer("auto-fetched commits");
  const tip = target.tip;
  // `vars(a).get("_queue_base_invariant")` is None when unset, and a None tip equals it.
  return (tip !== null && fetched.includes(tip)) || tip === (a["_queue_base_invariant"] ?? null);
}

function stale(input: AdmitInput): never {
  const { a, target, repoDir } = input;
  input.emit(`target stale: run ${target.fix}`);
  const tracking = `${named(target.remote)}/${named(target.branch)}`;
  // `shlex.quote(None)` is `''`: a falsy word quotes as empty.
  const mergeBase = ["git", "-C", repoDir, "merge-base", tracking, target.head ?? ""].map(
    shellQuote,
  );
  const retry = landCheckCommand(a, a["plan"] === true ? ["--plan"] : [], ["base"]);
  const verify = `run ${target.fix}, then run ${retry} --base "$(${mergeBase.join(" ")})"`;
  throw new LandingError(`cannot verify --base as an ancestor of the fetched tip; ${verify}`);
}

/** The holds that name a remote, a contained head or a moved tip. */
function remoteHold(input: AdmitInput, retry: string): LandingStop {
  const { target } = input;
  if (target.fix === "")
    return hold(UNKNOWN, HOLD + target.reason + (target.adapter ? `; ${ADAPTER}` : ""));
  if (target.adapter) input.emit(`alternative: ${ADAPTER}`);
  return hold(UNKNOWN, `${HOLD}${target.reason}; run ${target.fix}, then run ${retry}`);
}

/** The setup-then-retry hold for a missing remote, branch or default branch. */
function setupHold(input: AdmitInput, retry: string): LandingStop {
  const { a, target, emit } = input;
  if (target.kind === "no-remote") {
    if (truthy(optStr(a, "repo_name")) && input.git(["rev-parse", "--git-dir"]).code !== 0)
      throw new LandingError("pass a git checkout with --repo-dir");
    emit(`${HOLD}${target.reason}`);
    if (target.setup === "") {
      const add = "add an origin remote for the target repository and fetch its default branch";
      return hold(UNKNOWN, `${add}, then ${retry}`);
    }
  } else if (target.kind === "default")
    emit(
      `${HOLD}determine the target tip by fetching the default branch, or rerun with --adapter github`,
    );
  else emit(`${HOLD}determine the target tip by fetching the target branch`);
  const action = `(${target.setup}) && ${retry}`;
  if (!long(action)) return hold(UNKNOWN, action);
  emit(`setup: (${target.setup})`);
  emit(`retry: ${retry}`);
  return hold(UNKNOWN, "run the setup command above, then the retry command above");
}

/** `admit`: undefined admits the target; otherwise the hold. Throws `LandingError` for L1.7. */
export function admitTarget(input: AdmitInput): LandingStop | undefined {
  const { target, replay, repoDir } = input;
  if (admitted(input.a, target)) return undefined;
  const retry = landCheckCommand(replay, ["--repo", repoDir], ["repo"]);
  if (target.kind === "unresolved") {
    const reviewHead =
      target.resolve !== "" || target.ask !== ""
        ? `${landCheckCommand(replay, ["--repo", repoDir], ["repo", "head"])} --head ${REVIEW_HEAD}`
        : retry;
    const setup = target.resolve === "" ? target.fix : target.resolve;
    return holdSteps(input.emit, target.reason, setup, reviewHead, target.ask);
  }
  if (target.kind === "unreadable") {
    if (target.timedOut) return hold("checks-pending", HOLD + "wait-checks budget expired");
    if (target.fix !== "") return holdSteps(input.emit, target.reason, target.fix, retry);
    return hold(UNKNOWN, `${HOLD}${target.reason}; run ${retry}`);
  }
  if (target.kind === "stale") return stale(input);
  if (["remote", "head", "moved"].includes(target.kind)) return remoteHold(input, retry);
  return setupHold(input, retry);
}
