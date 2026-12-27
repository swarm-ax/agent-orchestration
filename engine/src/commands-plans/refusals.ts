import { pyRepr } from "../core/entry.ts";
import { opaqueArgument, pyPrintable, utf8Io } from "../host/text.ts";
import { pythonRegex } from "../parity/regex.ts";
import {
  deferNow,
  flagValue,
  guarded,
  handled,
  isPrintable,
  missingPlan,
  pyStrip,
  readArgs,
  refusal,
  requirePristine,
  type PlanCommandResult,
  type PlansEnv,
} from "./types.ts";

// Refusals the oracle makes before it reads a plan, and the answer for a plan that does not
// exist, in a sandbox without assets, plans, ledger or repository policy (`requirePristine`).
// Everything that would read or write state (an existing plan, a recorded decision, any other
// flag) defers; so do spellings argparse or `expanduser` could treat differently.
const MODES = ["sync", "handoff", "ready", "lifecycle"];
const itemId = pythonRegex("^[A-Za-z0-9][A-Za-z0-9._-]*$");

export function runPlan(argv: readonly string[], env: PlansEnv): PlanCommandResult {
  return guarded(() => {
    const locale = env.env ?? {};
    utf8Io(locale);
    const args = readArgs(argv, ["--note", "--outcome"], []);
    const [operation, plan, ...extra] = args.positionals;
    const outcome = flagValue(args, "--outcome");
    const note = flagValue(args, "--note");
    if (plan === undefined || extra.length > 0 || !["close", "reopen"].includes(operation ?? ""))
      deferNow("argparse decides");
    if (outcome !== undefined && !["done", "dropped"].includes(outcome)) deferNow("invalid choice");
    requirePristine(env);
    missingPlan(env, plan);
    if (operation === "reopen" && (note !== undefined || outcome !== undefined))
      return refusal("pass --note and --outcome only to plan close");
    opaqueArgument(note ?? "", locale);
    const text = pyStrip(note ?? "");
    if (operation === "close" && (text === "" || !pyPrintable(text)))
      return refusal("give --note a single-line closing reason");
    return refusal("restore read and write access to the plan and its receipts");
  });
}

export function runItem(argv: readonly string[], env: PlansEnv): PlanCommandResult {
  return guarded(() => {
    const { positionals } = readArgs(argv, [], []);
    const [plan, item, ...extra] = positionals;
    if (plan === undefined || extra.length > 0) deferNow("argparse decides");
    if (item === undefined || item === "") {
      requirePristine(env);
      return refusal(
        "pass a plan and item, or use item lifecycle <plan> with --event-file or --snapshot; see item --help",
      );
    }
    if (MODES.includes(plan)) deferNow("item mode");
    requirePristine(env);
    missingPlan(env, plan);
    if (pyStrip(item) === "" || !isPrintable(item))
      return refusal("give the item a single-line title or ID");
    return refusal("use a readable plan file and grant write access for item updates");
  });
}

export function runDecide(argv: readonly string[], env: PlansEnv): PlanCommandResult {
  return guarded(() => {
    const locale = env.env ?? {};
    utf8Io(locale);
    const args = readArgs(argv, [], ["--reject"]);
    const [plan, item, decision, ...extra] = args.positionals;
    if (plan === undefined || item === undefined || extra.length > 0) deferNow("argparse decides");
    opaqueArgument(decision ?? "", locale);
    requirePristine(env);
    missingPlan(env, plan);
    if (!itemId.test(item)) return refusal("pass an existing item ID");
    if (args.flags.has("--reject")) {
      if (decision !== undefined) return refusal("pass only a plan and item with decide --reject");
      return refusal("plan not found");
    }
    const text = pyStrip(decision ?? "");
    if (text === "" || !pyPrintable(text))
      return refusal("pass a nonempty single-line decision and a valid source thread ID");
    return deferNow("a decision records a gate and a ledger row");
  });
}

/** `pause` and `resume` on a plan that does not exist: the plan and its path are echoed back. */
export function runHold(
  command: "pause" | "resume",
  argv: readonly string[],
  env: PlansEnv,
): PlanCommandResult {
  return guarded(() => {
    const valued = ["--plan", "--item", "--ref", ...(command === "pause" ? ["--reason"] : [])];
    const args = readArgs(argv, valued, []);
    const plan = flagValue(args, "--plan");
    const scoped = args.flags.has("--item") && args.flags.has("--ref");
    const reasoned = command === "resume" || args.flags.has("--reason");
    if (args.positionals.length > 0 || plan === undefined || scoped || !reasoned)
      deferNow("argparse decides");
    requirePristine(env);
    const path = missingPlan(env, plan);
    return handled(1, [
      `error: plan ${pyRepr(plan)} could not be found at ${pyRepr(path)}`,
      "action: orch.py board --full",
    ]);
  });
}
