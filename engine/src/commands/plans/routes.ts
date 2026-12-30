import { existsSync, lstatSync, readdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { pythonRegex } from "../../parity/regex.ts";
import { readRegularFile } from "../../regular-file.ts";
import { deferNow } from "../shared/result.ts";
import { isAbsent, planTarget } from "../shared/sandbox.ts";
import type { Host } from "./host.ts";
import { decisionKeys, planRepo } from "./plan-fields.ts";
import { scanPlan, type Plan, type PlansEnv } from "./plan-file.ts";
import { isClosed, itemsLayout, OWNER, stateKind, unescape } from "./table.ts";

const STATE_HEADING = pythonRegex(String.raw`(?:^|[\r\n])#{1,6}\s+current state`);
/**
 * The other Markdown plans beside the assets file that could hold an Items table. Links are
 * followed with `planTarget`, and a dangling one or a directory is skipped, as the oracle does. It
 * finds no rows in a text without a "needs owner" header cell, so such a plan is not parsed.
 */
function otherPlans(env: PlansEnv, own: string): string[] {
  const dir = join(dirname(resolve(env.cwd, env.assetsPath)), "plans");
  if (isAbsent(dir)) return [];
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return deferNow("plans folder cannot be listed");
  }
  names = names.filter((n) => n.endsWith(".md") && !n.endsWith(".log.md"));
  return names.flatMap((name) => {
    const link = join(dir, name);
    if (lstatSync(link).isSymbolicLink() && !existsSync(link)) return [];
    if (statSync(link).isDirectory()) return [];
    const path = planTarget(link) ?? deferNow("plan changed");
    if (path === own) return [];
    const text = readRegularFile(path, "utf8").toLowerCase();
    // The oracle finds rows only under a Current state heading, in a table with a needs-owner column.
    return text.includes("needs owner") && STATE_HEADING.test(text) ? [path] : [];
  });
}

/**
 * A state or owner change on a row with a ref makes the oracle print a `decision route:` line for
 * a row of another open plan, with another owner, that waits on a decision key the row shares (rows
 * of the edited plan share its owner). No route is printed here, so any row that could be one
 * defers, whoever owns it.
 */
export function requireNoRoute(env: PlansEnv, plan: Plan, ref: string, host: Host): void {
  const keys = decisionKeys(ref, planRepo(plan, host.defaultRepo), host.forgeBatch);
  if (keys.size === 0) return;
  const routed = otherPlans(env, plan.path).some((path) => {
    const other = scanPlan(path);
    const found = itemsLayout(other);
    if (found === undefined || isClosed(other)) return false;
    const [repo, at] = [planRepo(other, host.defaultRepo), found.columns.get("ref") ?? -1];
    return found.rows.some(
      (row) =>
        (OWNER.exec(row.owner)?.[2] !== undefined ||
          stateKind(row.state, host.folded) === "needs-owner") &&
        [...decisionKeys(unescape(row.cells[at] ?? ""), repo, host.forgeBatch)].some((key) =>
          keys.has(key),
        ),
    );
  });
  if (routed) deferNow("a decision route names another plan's row");
}
