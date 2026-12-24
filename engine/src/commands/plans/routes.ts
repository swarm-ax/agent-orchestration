import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { pyStrip } from "../../commands-plans/types.ts";
import { pythonRegex } from "../../parity/regex.ts";
import type { StatePrefixes } from "../../plan-catalog/states.ts";
import { deferNow } from "../shared/result.ts";
import { isAbsent } from "../shared/sandbox.ts";
import { scanPlan, type Plan, type PlansEnv } from "./plan-file.ts";
import { isClosed, itemsLayout, OWNER, stateKind, unescape, type Layout } from "./table.ts";

const NUMBERS = pythonRegex(String.raw`[0-9]+`, "g");
const ZEROS = pythonRegex(String.raw`^0+(?=[0-9])`);
const STATE_HEADING = pythonRegex(String.raw`(?:^|[\r\n])#{1,6}\s+current state`);
// `#5-9` names every number between, so digits alone cannot rule a match out.
const RANGE = pythonRegex(String.raw`[0-9]\s*[-–—]\s*#?[0-9]`);

/** Whether two Ref cells can share a decision key: the same text, or a number both name. */
function mayShareRef(left: string, right: string): boolean {
  const [a, b] = [pyStrip(left), pyStrip(right)];
  if (a === "" || b === "") return false;
  if (a === b || RANGE.test(a) || RANGE.test(b)) return true;
  const numbers = (text: string): string[] =>
    (text.match(NUMBERS) ?? []).map((n) => n.replace(ZEROS, ""));
  const named = new Set(numbers(a));
  return numbers(b).some((n) => named.has(n));
}

/** The rows of one plan that wait for the owner and may carry `ref`. */
function waiting(layout: Layout, ref: string, folded: StatePrefixes): boolean {
  const at = layout.columns.get("ref") ?? -1;
  return layout.rows.some(
    (row) =>
      (OWNER.exec(row.owner)?.[2] !== undefined ||
        stateKind(row.state, folded) === "needs-owner") &&
      mayShareRef(ref, unescape(row.cells[at] ?? "")),
  );
}

/**
 * The other Markdown plans beside the assets file that could hold an Items table. Links are
 * followed and a dangling one or a directory is skipped, as the oracle does. It finds no rows in a
 * text without a "needs owner" header cell, so such a plan is not parsed (and may hold any text).
 */
function otherPlans(env: PlansEnv, own: string): string[] {
  const dir = join(dirname(resolve(env.cwd, env.assetsPath)), "plans");
  if (isAbsent(dir)) return [];
  const names = readdirSync(dir).filter((n) => n.endsWith(".md") && !n.endsWith(".log.md"));
  return names.flatMap((name) => {
    const link = join(dir, name);
    if (lstatSync(link).isSymbolicLink() && !existsSync(link)) return [];
    const path = realpathSync.native(link);
    const info = statSync(path);
    if (info.isDirectory() || path === own) return [];
    if (!info.isFile()) return deferNow("a plan beside this one is not a plain file");
    const text = readFileSync(path, "utf8").toLowerCase();
    // The oracle finds rows only under a Current state heading, in a table with a needs-owner column.
    return text.includes("needs owner") && STATE_HEADING.test(text) ? [path] : [];
  });
}

/**
 * A state or owner change on a row with a ref makes the oracle print a `decision route:` line for
 * a row of another open plan, with another owner, that waits on the same ref (rows of the edited
 * plan share its owner). No route is printed here, so any row that could be one defers, whoever
 * owns it.
 */
export function requireNoRoute(
  env: PlansEnv,
  plan: Plan,
  ref: string,
  folded: StatePrefixes,
): void {
  if (ref === "") return;
  const routed = otherPlans(env, plan.path).some((path) => {
    const other = scanPlan(path);
    const found = itemsLayout(other);
    return found !== undefined && !isClosed(other) && waiting(found, ref, folded);
  });
  if (routed) deferNow("a decision route names another plan's row");
}
