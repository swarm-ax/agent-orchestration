import { readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import type { PyJson } from "../landing/forge/py-json.ts";
import { prepareCommandGate } from "../ledger/command-gate.ts";
import { gateDigest, gateLabel } from "../ledger/gate-rows.ts";
import { readBounded } from "../ops/files.ts";
import { deferNow } from "../shared/result.ts";
import { planRepo } from "./plan-fields.ts";
import { MAX_PLAN_BYTES, scanPlanText, type Edit, type Plan, type PlansEnv } from "./plan-file.ts";
import type { itemHost } from "./read-host.ts";

/** True if the current plan or any `*.md` plan in `plansDir` carries candidate Decisions cells. */
export function plansHaveDecisions(
  env: PlansEnv,
  current: Plan,
  hasDecisions: (plan: Pick<Plan, "lines" | "plain" | "span">) => boolean,
  plansDir?: string,
): boolean {
  if (hasDecisions(current)) return true;
  const pdir =
    plansDir === undefined
      ? join(dirname(resolve(env.cwd, env.assetsPath)), "plans")
      : resolve(env.cwd, plansDir);
  let entries: string[];
  try {
    entries = readdirSync(pdir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    return deferNow("plans directory unreadable");
  }
  for (const name of entries) {
    if (!name.endsWith(".md") || name.endsWith(".log.md")) continue;
    const read = readBounded(join(pdir, name), MAX_PLAN_BYTES);
    if (typeof read === "string" || read.length > MAX_PLAN_BYTES)
      return deferNow("plan unreadable during reject scan");
    try {
      if (hasDecisions(scanPlanText(read.toString("utf8")))) return true;
    } catch {
      return deferNow("plan unreadable during reject scan");
    }
  }
  return false;
}

/** Validate the same index under its lock before committing the plan and resolving the hold. */
export function decisionGate(
  env: PlansEnv,
  { gateLedger, defaultRepo }: ReturnType<typeof itemHost>,
  item: string,
  preciseNow: string | undefined,
): ((plan: Plan, owner: string) => NonNullable<Edit["commit"]>) | undefined {
  if (gateLedger === undefined) return undefined;
  const scope = { ...env, assetsPath: resolve(env.cwd, env.assetsPath) };
  return (plan, owner) => {
    const repo = planRepo(plan, defaultRepo);
    const record = prepareCommandGate(scope, gateLedger, {
      gate: "decide",
      label: `${gateDigest([plan.path, null]).slice(0, 12)}:${gateLabel(item)}`,
      now: "",
      ...(preciseNow === undefined ? {} : { preciseNow }),
      root: env.repoRoot,
      ...(repo === undefined ? {} : { repo }),
      inputs: new Map<string, PyJson>([
        ["owner", owner],
        ["saved", true],
      ]),
    });
    return (write) => {
      let result!: ReturnType<typeof write>;
      const notes = record(() => {
        result = write();
        return result.status === "handled" && result.exitCode === 0;
      });
      if (result.status === "handled" && notes.length !== 0)
        return { ...result, stdout: notes.join("\n") + "\n" + result.stdout };
      return result;
    };
  };
}
