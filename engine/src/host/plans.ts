import { dirname, join, resolve } from "node:path";

import { readBoardPlan, type Plan, type Use } from "../commands/board/board-plans.ts";
import { planFile, plansEntries } from "../commands/board/sandbox.ts";
import { deferNow } from "../commands/shared/result.ts";
import { planTarget } from "../commands/shared/sandbox.ts";
import { defaultStatePrefixes, fold } from "../plan-catalog/states.ts";
import type { AssetsView, HostInput } from "./types.ts";

export type PlanSet = {
  dir: string;
  plans: readonly Plan[] | undefined;
};

function requireDefaultStates(assets: AssetsView | undefined): void {
  if (assets === undefined) return;
  if (JSON.stringify(assets.board.folded) !== JSON.stringify(fold(defaultStatePrefixes)))
    deferNow("custom board state prefixes need Python");
}

/** The plans of `dir` (default: `plans/` beside assets.yaml), as `board` or the batch `tick` reads them. */
export function openPlans(
  input: HostInput,
  assets: AssetsView | undefined,
  dir?: string,
  use: Use = "board",
): PlanSet {
  requireDefaultStates(assets);
  const folder = resolve(
    input.cwd,
    dir ?? join(dirname(resolve(input.cwd, input.assetsPath)), "plans"),
  );
  const plans = plansEntries(folder)
    ?.filter(planFile)
    .map((name) => name.slice(0, -3))
    .sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))
    .map((slug) => readPlan(join(folder, slug + ".md"), slug, use));
  return { dir: folder, plans };
}

function readPlan(path: string, slug: string, use: Use): Plan {
  try {
    // The slug stays the entry's name: the oracle opens the entry and never renames it.
    return readBoardPlan(planTarget(path) ?? deferNow("plan changed"), slug, use);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== undefined || error instanceof TypeError)
      return deferNow("plan is not readable UTF-8");
    throw error;
  }
}
