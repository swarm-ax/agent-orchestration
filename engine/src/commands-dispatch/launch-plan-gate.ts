// Apply launch's managed plan validation, pause diagnostics, and payload cleanup.
import { dirname, join, resolve } from "node:path";

import { runPlanCheck } from "../commands-plans/plan-check.ts";
import { pyRepr } from "../core/entry.ts";
import { planLabel } from "../supervision/plans.ts";
import type { BriefOptions } from "./launch-compiled.ts";
import type { OutputTarget } from "./launch-execution.ts";
import { cleanupLaunchPayload } from "./launch-payload.ts";
import { inspectPause, launchPauseRef, scanPauses } from "./launch-plan-read.ts";
import { shellQuote } from "./pycompat.ts";
import { action, deferNow, handled, type DispatchEnv, type DispatchResult } from "./result.ts";

export function checkLaunchPlan(
  planPath: string | undefined,
  multiItem: boolean,
  options: BriefOptions,
  target: OutputTarget,
  env: DispatchEnv,
  title: string,
): { path?: string; report?: DispatchResult; notes: string[] } {
  const requested = options.ref ?? "";
  const ref = requested === "" ? launchPauseRef(title) : requested;
  const thread = options.resume ?? "";
  const home = env.env?.HOME ?? process.env.HOME ?? "";
  const preview = options.printBrief === true;
  const clean = () => (preview ? [] : cleanupLaunchPayload(target.path, target.display));
  const report = (code: number, lines: string[]) => ({
    notes: [],
    report: preview ? handled(code, [], lines) : handled(code, lines),
  });

  if (planPath === undefined) {
    if (ref === "" && thread === "") return { notes: [] };
    const folder = env.plansDir ?? join(dirname(resolve(env.cwd, env.assetsPath)), "plans");
    const found = scanPauses(folder, ref, thread);
    const notes = found.unreadable
      .slice(0, 10)
      .map(
        (path) =>
          "note: unreadable pause state in " +
          planLabel(path, home) +
          "; restore file access or repair its pause record",
      );
    if (found.unreadable.length > 10)
      notes.push("note: … " + (found.unreadable.length - 10) + " more (rerun with --full)");
    return found.hold === undefined
      ? { notes }
      : report(0, [...notes, ...clean(), action(found.hold)]);
  }

  const pause = inspectPause(planPath, ref, thread, true);
  if (pause.unreadable !== undefined)
    return report(1, [
      "error: cannot check owner pause scope in " + pyRepr(pause.unreadable),
      action("${EDITOR:-vi} " + shellQuote(pause.unreadable)),
    ]);
  if (pause.hold !== undefined) return report(0, [...clean(), action(pause.hold)]);
  const problems = managedPlanProblems(planPath, multiItem, env, home);
  return problems === undefined
    ? { path: planPath, notes: [] }
    : report(1, [...clean(), ...problems]);
}

function managedPlanProblems(
  planPath: string,
  multiItem: boolean,
  env: DispatchEnv,
  home: string,
): string[] | undefined {
  const args = multiItem ? ["--multi-item", planPath] : [planPath];
  if (env.assetsPath !== "") args.push("--assets", env.assetsPath);
  if (env.plansDir !== undefined) args.push("--plans-dir", env.plansDir);
  const checked = runPlanCheck(args, { ...env, home, env: env.env ?? {} });
  if (checked.status === "defer") deferNow(checked.reason);
  const lines = checked.stdout.slice(0, -1).split("\n");
  if (checked.exitCode === 0 && lines.at(-1)?.startsWith("action: ok; ") === true) return undefined;
  return lines;
}
