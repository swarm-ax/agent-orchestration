import { runPlan } from "../../commands-plans/entry.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { guarded, handled, type CommandResult } from "../shared/result.ts";
import { runPlansClose } from "./close.ts";
import { editPlan, locateNamed, type PlansEnv } from "./plan-file.ts";
import { holdHost } from "./read-host.ts";

const SAFE = pythonRegex(String.raw`^[\x21-\x7e]+\Z`);
const CLOSED = pythonRegex(String.raw`^<!-- orch:closed [^ ]+ -->\Z`);

/**
 * `orch.py plan reopen <plan>` on an existing plan file: drops the `orch:closed` marker line from
 * Current state. `plan close` goes to `close.ts`; every other spelling and a plan that does not
 * exist stay with the refusals of `commands-plans`.
 */
export function runPlansReopen(argv: readonly string[], env: PlansEnv): CommandResult {
  return guarded(() => {
    const [operation, name] = argv;
    if (operation === "close") return runPlansClose(argv, env);
    const plain = argv.length === 2 && operation === "reopen" && name !== undefined;
    if (!plain || name.startsWith("-") || !SAFE.test(name)) return runPlan(argv, env);
    holdHost(env, true);
    const path = locateNamed(env, name);
    if (path === undefined) return runPlan(argv, env);
    return editPlan(env, path, (plan) => {
      if (plan.span === undefined)
        return { result: handled(1, ["action: use a plan with a Current state section"]) };
      const [start, end] = plan.span;
      const marks = new Set<number>();
      for (let at = start + 1; at < end; at++) if (CLOSED.test(plan.plain[at] ?? "")) marks.add(at);
      const lines = marks.size > 0 ? plan.lines.filter((_, at) => !marks.has(at)) : undefined;
      return { result: handled(0, ["action: none; plan open"]), lines };
    });
  });
}
