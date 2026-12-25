import { lstatSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { helpText } from "../commands/shared/help.ts";
import { isAscii, isPrintable, isProviderModelEffort, pyStrip, serviceTiers } from "./pycompat.ts";
import { prepareReceiptInput, readReceipt } from "./receipt-lookup.ts";
import {
  action,
  deferNow,
  type DispatchEnv,
  type DispatchHooks,
  type DispatchResult,
  flagValue,
  guarded,
  handled,
  isDeferral,
  readArgs,
} from "./result.ts";
import { shorthandScope } from "./shorthand-scope.ts";
import { finalCheckout, finalFlags } from "./verdict-range.ts";
import { runVerdict } from "./verdict.ts";

const missing = (path: string): boolean => {
  try {
    return lstatSync(path, { throwIfNoEntry: false }) === undefined;
  } catch {
    return false;
  }
};

function pristine(env: DispatchEnv): boolean {
  const beside = dirname(resolve(env.cwd, env.assetsPath));
  return [
    env.assetsPath,
    join(beside, "ledger.jsonl"),
    join(beside, "plans"),
    join(env.repoRoot, ".agents", "orchestration.md"),
    join(env.repoRoot, "AGENTS.md"),
  ].every((path) => missing(resolve(env.cwd, path)));
}

const expectedProblem = "pass --expected P:M@E[,default|fast|ultrafast] or --expected @RECEIPT";

function expectedRefusal(expected: string, env: DispatchEnv): string | undefined {
  if (!isAscii(expected) || expected.includes("\0")) deferNow("non-ASCII expected");
  if (expected.startsWith("@")) {
    const file = expected.slice(1);
    if (file.startsWith("~")) deferNow("home path");
    if (file !== "" && !missing(resolve(env.cwd, file))) deferNow("receipt file exists");
    return "pass a readable JSON select receipt with --expected @FILE";
  }
  const comma = expected.indexOf(",");
  const selection = comma < 0 ? expected : expected.slice(0, comma);
  const tier = comma < 0 || comma === expected.length - 1 ? "default" : expected.slice(comma + 1);
  return isProviderModelEffort(selection) && serviceTiers.includes(tier)
    ? undefined
    : expectedProblem;
}

const observation = [
  "--worker-run",
  "--observed",
  "--harness",
  "--role",
  "--provider",
  "--model",
  "--effort",
  "--service-tier",
  "--executed-model",
];
const roles = ["implementer", "reviewer", "orchestrator"];

function earlyArgDefers(args: ReturnType<typeof readArgs>, ref: string): void {
  if (args.flags.has("--observed") || args.flags.has("--resumed")) deferNow("observed or resumed");
  if (pyStrip(ref) === "" || !isPrintable(ref)) return;
  for (const name of observation) {
    const raw = flagValue(args, name);
    if (raw !== undefined && (!isAscii(raw) || !isPrintable(raw))) deferNow("observed value");
  }
  const tier = flagValue(args, "--service-tier");
  if (
    tier !== undefined &&
    !["", "default", "unknown", "unverified"].includes(pyStrip(tier).toLowerCase())
  )
    deferNow("a service tier other than default");
}

function selectionRefusal(
  args: ReturnType<typeof readArgs>,
  env: DispatchEnv,
  hooks?: DispatchHooks,
): DispatchResult {
  const ref = flagValue(args, "--ref");
  const selection = flagValue(args, "--selection");
  if (args.positionals.length > 0 || ref === undefined || selection === undefined)
    deferNow("argparse decides");
  if (flagValue(args, "--expected") !== undefined) deferNow("exclusive flags");
  if (observation.some((name) => flagValue(args, name) === "")) deferNow("empty value");
  const role = flagValue(args, "--role");
  if (role !== undefined && !roles.includes(role)) deferNow("argparse choice");
  earlyArgDefers(args, ref);
  const input = {
    ref,
    selection,
    ledger: flagValue(args, "--ledger"),
    now: flagValue(args, "--now"),
  };
  const prepared = prepareReceiptInput(input, env);
  const checkout = finalCheckout(args, env);
  const loadAttempt = (insideLock: boolean) => {
    let found: ReturnType<typeof readReceipt>;
    try {
      found = readReceipt(input, checkout, prepared, insideLock, hooks);
    } catch (error) {
      if (isDeferral(error)) throw error;
      return deferNow("receipt state needs Python");
    }
    if (typeof found === "string")
      return { kind: "handled" as const, result: handled(1, [action(found)]) };
    if (found.row.role === "orchestrator") deferNow("orchestrator receipt");
    if (!args.flags.has("--final-review")) {
      const scoped = shorthandScope(
        ref,
        { row: found.row, assets: found.assets, view: found.view },
        checkout,
      );
      if (scoped.status === "defer") deferNow(scoped.reason);
      if (scoped.status === "refuse")
        return { kind: "handled" as const, result: handled(1, [action(scoped.message)]) };
    }
    return { kind: "accepted" as const, accepted: found };
  };
  const first = loadAttempt(false);
  if (first.kind === "handled") return first.result;
  return runVerdict(args, first.accepted, checkout, loadAttempt, hooks);
}

export function runDispatchCheck(
  argv: readonly string[],
  env: DispatchEnv,
  hooks?: DispatchHooks,
): DispatchResult {
  const help = helpText("dispatch-check", argv);
  if (help !== undefined) return { status: "handled", exitCode: 0, stdout: help, stderr: "" };
  return guarded(() => {
    const valued = ["--ref", "--expected", "--selection", "--ledger", "--now", ...observation];
    const args = readArgs(argv, [...valued, ...finalFlags], ["--resumed", "--final-review"]);
    if (args.flags.has("--selection")) return selectionRefusal(args, env, hooks);
    if ([...args.flags.keys()].some((name) => name !== "--ref" && name !== "--expected"))
      deferNow("an observation records a gate");
    const ref = flagValue(args, "--ref");
    const expected = flagValue(args, "--expected");
    if (args.positionals.length > 0 || ref === undefined || expected === undefined) {
      deferNow("argparse decides");
    }
    if (!pristine(env)) deferNow("state on disk");
    if (!isAscii(ref)) deferNow("non-ASCII ref");
    if (pyStrip(ref) === "" || !isPrintable(ref)) {
      return handled(1, [action("pass a single-line item label with --ref")]);
    }
    const refusal = expectedRefusal(expected, env);
    if (refusal === undefined) deferNow("well-formed expected records a gate");
    return handled(1, [action(refusal)]);
  });
}
