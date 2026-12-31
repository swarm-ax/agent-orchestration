import { runPlan } from "../../commands-plans/entry.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { parseFlagsWith } from "../shared/argv.ts";
import { guarded, handled, type CommandResult } from "../shared/result.ts";
import { runPlansClose } from "./close.ts";
import { holdRules } from "./hold-args.ts";
import { editPlan, locateNamed, type PlansEnv } from "./plan-file.ts";
import { flagText, planPathRules, withAssets } from "./plan-options.ts";
import { holdHost } from "./read-host.ts";

const CLOSED = pythonRegex(String.raw`^<!-- orch:closed [^ ]+ -->\Z`);

/**
 * `orch.py plan reopen <plan>` on an existing plan file: drops the `orch:closed` marker line from
 * Current state. `plan close` goes to `close.ts`; every other spelling and a plan that does not
 * exist stay with the refusals of `commands-plans`.
 */
export function runPlansReopen(argv: readonly string[], inputEnv: PlansEnv): CommandResult {
  return guarded(() => {
    const [operation, name, ...rest] = argv;
    if (operation === "close") return runPlansClose(argv, inputEnv);
    if (operation !== "reopen" || name === undefined || name.startsWith("-"))
      return runPlan(argv, inputEnv);
    const flags = parseFlagsWith(
      planPathRules(holdRules(inputEnv)),
      {
        command: "plan",
        valued: {
          "--assets": null,
          "--plans-dir": null,
          "--now": null,
          "--note": null,
          "--outcome": ["done", "dropped"],
        },
        switches: ["--full"],
        required: [],
        lastWins: ["--assets", "--plans-dir", "--now", "--note", "--outcome", "--full"],
      },
      rest,
    );
    const env = withAssets(inputEnv, flags);
    holdHost(env, true);
    if (flags.has("--note") || flags.has("--outcome"))
      return handled(1, ["action: pass --note and --outcome only to plan close"]);
    const path = locateNamed(env, name, true, flagText(flags, "--plans-dir"));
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
