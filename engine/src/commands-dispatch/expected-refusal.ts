import { lstatSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { isAscii, isProviderModelEffort, serviceTiers } from "./pycompat.ts";
import { deferNow, type DispatchEnv } from "./result.ts";

export { checkContextChoices, contextFlags } from "./expected-context.ts";
export { expectedObservation, plainExpected } from "./expected-observation.ts";

const missing = (path: string): boolean => {
  try {
    return lstatSync(path, { throwIfNoEntry: false }) === undefined;
  } catch {
    return false;
  }
};

export function pristine(env: DispatchEnv): boolean {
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

export function expectedRefusal(expected: string, env: DispatchEnv): string | undefined {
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
