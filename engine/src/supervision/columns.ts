// Header drift between the plan catalog and Python's `_items_layout` (orch_plans.py): Python
// finds the Items table by its "needs owner" header and gives each `_ITEM_COLS` key, in order,
// the first unused column its pattern finds, while the catalog matches exact header names.
import { pythonRegex } from "../parity/regex.ts";
import type { Table } from "../plan-catalog/boundary.ts";

const PATTERNS = [
  ["needsOwner", "needs owner"],
  ["id", "^(?:id|item id)$"],
  ["item", "item|program|work"],
  ["what", "what|change"],
  ["state", "state|status"],
  ["prIssue", "pr|issue|ref|link"],
  ["note", "^notes?$"],
  ["after", "^(?:after|depends on)$"],
  ["updated", "^(?:updated|updated at)$"],
  ["threads", "^threads?$"],
  ["harnesses", "^thread harnesses$"],
  ["decisions", "^decisions$"],
  ["failureClass", "^failure class$"],
  ["askedAt", "^asked at$"],
  ["rejected", "^rejected decisions$"],
].map(([key, pattern]) => [key, pythonRegex(String.raw`\b(?:${pattern ?? ""})\b`)] as const);

/** The columns the local tick reads, with the header name both readers agree on. */
const READ = new Map([
  ["id", "ID"],
  ["state", "State"],
  ["needsOwner", "Needs owner"],
  ["prIssue", "PR / issue"],
  ["threads", "Threads"],
  ["harnesses", "Thread harnesses"],
]);

/** Why Python's tick would read a column the local tick reads from another one, if it would. */
export function headerDrift(table: Table): string | undefined {
  const names = table.columns.map(({ name }) => name.toLowerCase());
  if (!names.includes("needs owner"))
    return `no "Needs owner" column, so Python's tick finds no Items table here`;
  const python = new Map<string | undefined, number>();
  for (const [key, pattern] of PATTERNS) {
    const index = names.findIndex(
      (name, k) => ![...python.values()].includes(k) && pattern.test(name),
    );
    if (index !== -1) python.set(key, index);
  }
  for (const [key, header] of Array.from(READ)) {
    const index = python.get(key);
    const local = table.columns.findIndex((column) => column.key === key);
    // A legacy table has no ID column: both readers take the ID from the Item column.
    if (index === undefined && key === "id") continue;
    if ((index ?? -1) !== local) {
      const name = table.columns[index ?? local]?.name ?? "";
      return `column "${name}" is read differently by Python's tick; rename it to "${header}"`;
    }
  }
  return undefined;
}
