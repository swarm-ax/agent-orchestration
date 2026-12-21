import { lstatSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { isAscii, isPrintable, isProviderModelEffort, pyStrip, serviceTiers } from "./pycompat.ts";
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

// `dispatch-check` records a gate row and a ledger row for every observation it judges, so the port
// never judges one. It answers only the two refusals Python makes before any state is read, and only
// where Python can have no state to read: no assets file, no ledger, no plans directory and no repo
// policy. Everything else (a well-formed --expected, --selection, --observed, setting flags,
// --final-review, --resumed, --harness, --assets, --ledger, ...) defers.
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

export function runDispatchCheck(argv: readonly string[], env: DispatchEnv): DispatchResult {
  return guarded(() => {
    const args = readArgs(argv, ["--ref", "--expected"], []);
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
