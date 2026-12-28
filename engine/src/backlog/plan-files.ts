import { basename, join } from "node:path";

import { readBoardPlan, type Plan } from "../commands/board/board-plans.ts";
import { planFile, plansEntries } from "../commands/board/sandbox.ts";
import { deferNow } from "../commands/shared/result.ts";
import { isAbsent, planTarget, realPathOf } from "../commands/shared/sandbox.ts";
import { printable, pyPrintable } from "../host/text.ts";
import type { StatePrefixes } from "../plan-catalog/states.ts";
import { absolute } from "./host-files.ts";

type Locale = Readonly<Record<string, string | undefined>>;
type PlanInput = { path: string; plan: Plan };

export class PlanReadError extends Error {}

function readPlan(
  full: string,
  spelling: string,
  named: boolean,
  locale: Locale,
  statePrefixes?: StatePrefixes,
): PlanInput | undefined {
  try {
    const path = planTarget(full);
    if (path !== undefined) {
      if (!pyPrintable(path)) deferNow("plan path needs Python");
      printable(path, locale);
      const name = basename(named ? path : full);
      return {
        path,
        plan: readBoardPlan(
          path,
          name.endsWith(".md") ? name.slice(0, -3) : name,
          "backlog",
          statePrefixes,
          locale,
        ),
      };
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" && !named) return undefined;
    if (code === "ERR_ENCODING_INVALID_ENCODED_DATA" || code === "EACCES" || code === "ENOENT")
      throw new PlanReadError(spelling);
    throw error;
  }
  if (named) throw new PlanReadError(spelling);
  return undefined;
}

function explicitPlan(
  cwd: string,
  folder: string,
  named: string,
  locale: Locale,
  statePrefixes?: StatePrefixes,
): PlanInput | undefined {
  const direct = absolute(cwd, named);
  const path =
    named.includes("/") || !isAbsent(direct)
      ? direct
      : join(folder, named.endsWith(".md") ? named : named + ".md");
  const spelling = realPathOf(path);
  if (!pyPrintable(spelling)) deferNow("plan path needs Python");
  return readPlan(path, printable(spelling, locale), true, locale, statePrefixes);
}

export function discoverPlans(
  cwd: string,
  dir: string,
  named: string | undefined,
  locale: Locale,
  statePrefixes?: StatePrefixes,
): { name: string | undefined; plans: Map<string, PlanInput> } {
  const folder = absolute(cwd, dir);
  if (!pyPrintable(folder)) deferNow("plan path needs Python");
  printable(folder, locale);
  const extra =
    named === undefined ? undefined : explicitPlan(cwd, folder, named, locale, statePrefixes);
  const inventory = new Set(plansEntries(folder) ?? []);
  const plans = new Map<string, PlanInput>();
  // Admitted names are BMP, so code-unit and Python code-point ordering agree.
  for (const slug of [...inventory]
    .filter(planFile)
    .map((file) => file.slice(0, -3))
    .sort()) {
    const file = slug + ".md";
    if (!pyPrintable(file)) deferNow("plan name needs Python");
    printable(file, locale);
    const found = readPlan(
      join(folder, file),
      dir === "/" ? "/" + file : dir + "/" + file,
      false,
      locale,
      statePrefixes,
    );
    if (found === undefined) continue;
    if (inventory.has(found.plan.slug + ".threads.json")) deferNow("plan snapshots need Python");
    plans.set(found.plan.slug, found);
  }
  if (extra !== undefined && plans.get(extra.plan.slug)?.path !== extra.path)
    plans.set(extra.plan.slug, extra);
  return { name: extra?.plan.slug, plans };
}
