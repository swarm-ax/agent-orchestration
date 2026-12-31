import { relative, resolve } from "node:path";

import { addedProcessTests } from "../empty-process-tests.ts";
import { isShardedProcessTest } from "../run-tests.ts";
import { loadProcessWeights } from "./process-weights.ts";

const engine = resolve(import.meta.dirname, "../..");
const repo = resolve(engine, "..");

/** The sharded process tests among `added` (repository paths) that no weight file names. */
export function unweighted(
  added: readonly string[],
  weights: ReadonlyMap<string, number>,
): string[] {
  return added
    .map((file) => relative(engine, resolve(repo, file)))
    .filter((file) => isShardedProcessTest(file) && !weights.has(file));
}

/**
 * Each change weighs the process tests it adds, so the share of unweighted files cannot grow one
 * pull request at a time and then fail whichever batch happens to cross a global limit.
 */
export function runAddedWeightGuard(): number {
  const base = process.env["CANDIDATE_BASE"]?.trim() ?? "";
  try {
    const added = addedProcessTests(base === "" ? "origin/main" : base);
    const missing = unweighted(added, loadProcessWeights(import.meta.dirname).weights);
    if (missing.length === 0) return 0;
    const entries = missing.map((file) => `  "${file}": 4`).join(",\n");
    console.error(
      `process-weights: new process tests have no weight: ${missing.join(", ")}\n` +
        "action: add engine/tooling/test-timing/weights.d/<branch>.json with each file's " +
        `duration in seconds (use 4 if unmeasured):\n{\n${entries}\n}`,
    );
    return 1;
  } catch (error) {
    console.error(
      `process-weights: ${String(error)}\naction: set CANDIDATE_BASE to the candidate's base commit and rerun pnpm --dir engine run lint.`,
    );
    return 1;
  }
}
