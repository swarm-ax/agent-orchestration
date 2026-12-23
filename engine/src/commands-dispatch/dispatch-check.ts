import { lstatSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { isAscii, isPrintable, isProviderModelEffort, pyStrip, serviceTiers } from "./pycompat.ts";
import { receiptRefusal } from "./receipt-lookup.ts";
import {
  action,
  deferNow,
  type DispatchEnv,
  type DispatchResult,
  flagValue,
  guarded,
  handled,
  readArgs,
} from "./result.ts";
import { shorthandScope, type Vars } from "./shorthand-scope.ts";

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
];
const roles = ["implementer", "reviewer", "orchestrator"];

function selectionRefusal(
  args: ReturnType<typeof readArgs>,
  env: DispatchEnv,
  vars: Vars | undefined,
): DispatchResult {
  const ref = flagValue(args, "--ref");
  const selection = flagValue(args, "--selection");
  if (args.positionals.length > 0 || ref === undefined || selection === undefined)
    deferNow("argparse decides");
  if (flagValue(args, "--expected") !== undefined) deferNow("exclusive flags");
  if (observation.some((name) => flagValue(args, name) === "")) deferNow("empty value");
  const role = flagValue(args, "--role");
  if (role !== undefined && !roles.includes(role)) deferNow("argparse choice");
  const input = {
    ref,
    selection,
    ledger: flagValue(args, "--ledger"),
    now: flagValue(args, "--now"),
  };
  let message: string;
  try {
    message = receiptRefusal(input, env, (receipt, events, assets) =>
      shorthandScope(receipt, ref, events, assets, env, vars),
    );
  } catch {
    return deferNow("receipt state needs Python");
  }
  return handled(1, [action(message)]);
}

/** `vars` is the caller's environment, which git needs; without it a check that runs git defers. */
export function runDispatchCheck(
  argv: readonly string[],
  env: DispatchEnv,
  vars?: Vars,
): DispatchResult {
  return guarded(() => {
    const valued = ["--ref", "--expected", "--selection", "--ledger", "--now", ...observation];
    const args = readArgs(argv, valued, ["--resumed"]);
    if (args.flags.has("--selection")) return selectionRefusal(args, env, vars);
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
