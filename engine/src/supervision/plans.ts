// Plan reading for the local tick: the inputs `_conversation_observations` reads in
// skills/agent-orchestration/scripts/orch_snapshot.py, built on the plan-catalog kernels.
// Deliberate deltas: rows of a table without an ID column are skipped (Python derives their
// IDs), a plan whose table layout the catalog parser rejects is skipped with a note, and the
// owner comes only from `Owner thread:`, not from a legacy `<slug>.threads.json`.
import { Buffer } from "node:buffer";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { parseTable } from "../plan-catalog/boundary.ts";
import { heldItems, pauseView } from "../plan-catalog/pauses.ts";
import { blankIndentedHeadings } from "../plan-catalog/queries.ts";
import type { PlanInput } from "./model.ts";
import { hold, items, owner, refState } from "./plan-fields.ts";
import { shown } from "./text.ts";

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** `_safe_path`: `~`-relative under the home folder, else the last path segment. */
function safePath(path: string, home: string): string {
  let end = home.length;
  while (end > 1 && home[end - 1] === "/") end -= 1;
  const root = home.slice(0, end);
  if (path === root || path.startsWith(root + "/")) return "~" + path.slice(root.length);
  return path.split("/").findLast((part) => part !== "") ?? "?";
}

function readPlan(path: string, slug: string, maxChars: number): PlanInput | undefined {
  const text = utf8.decode(readFileSync(path));
  const view = pauseView(text);
  const keys = view.keys.includes("plan") ? ["plan"] : view.keys;
  const table = parseTable(Buffer.from(blankIndentedHeadings(text), "utf8"), true);
  const order = table === undefined ? [] : [...table.rows.keys()];
  const held = heldItems(text, table === undefined ? {} : refState(table), order);
  const rows = table === undefined ? [] : items(table, held);
  if (rows.length === 0 && keys.length === 0) return undefined;
  const end = view.span?.[1];
  return {
    slug,
    owner: end === undefined ? null : owner(view.plain, end, maxChars),
    holds: keys.map((key) => hold(slug, key)),
    items: rows,
  };
}

/** Plans in slug order; each unreadable plan becomes a note (`pause_read_note`). */
export function readPlans(
  dir: string,
  maxChars: number,
  home: string,
): { plans: PlanInput[]; notes: string[] } {
  const plans: PlanInput[] = [];
  const notes: string[] = [];
  const slugs = readdirSync(dir)
    .filter((name) => name.endsWith(".md") && !name.endsWith(".log.md"))
    .map((name) => name.slice(0, -3))
    .sort();
  for (const slug of slugs) {
    const path = join(dir, `${slug}.md`);
    try {
      const plan = readPlan(path, slug, maxChars);
      if (plan !== undefined) plans.push(plan);
    } catch (error) {
      const file = shown(safePath(path, home), 100);
      const table = error instanceof Error && error.message.startsWith("Invalid Items table");
      notes.push(
        table
          ? `skipped ${file}; repair its Items table for the local tick`
          : `unreadable pause state in ${file}; restore file access or repair its pause record`,
      );
    }
  }
  return { plans, notes };
}
