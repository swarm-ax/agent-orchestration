// Plan reading for the local tick: the inputs `_conversation_observations` reads in
// skills/agent-orchestration/scripts/orch_snapshot.py, built on the plan-catalog kernels.
// Fail visible: a plan the catalog parser cannot read in full (no Items table inside a Current
// state section, a rejected layout such as a second Current state or Items table, rows skipped
// for their width, or a header Python's `_items_layout` maps to other columns) is a note and an
// `unparsed` slug, and the tick defers to the LLM; this covers the layouts where the parser and
// Python's `_items_layout` differ. Plans are read only
// from regular files up to 8 MiB, never through a symlink or from a FIFO or device. The owner
// comes only from `Owner thread:`, not from a legacy `<slug>.threads.json`.
import { Buffer } from "node:buffer";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  readdirSync,
} from "node:fs";
import { join } from "node:path";

import { parseTable, type Table } from "../plan-catalog/boundary.ts";
import { heldItems, pauseView } from "../plan-catalog/pauses.ts";
import { blankIndentedHeadings } from "../plan-catalog/queries.ts";
import { headerDrift } from "./columns.ts";
import type { PlanInput } from "./model.ts";
import { hold, items, owner, refState } from "./plan-fields.ts";
import { shown } from "./text.ts";

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

class SkippedPlan extends Error {}

/** `_safe_path`: `~`-relative under the home folder, else the last path segment. */
function safePath(path: string, home: string): string {
  let end = home.length;
  while (end > 1 && home[end - 1] === "/") end -= 1;
  const root = home.slice(0, end);
  if (path === root || path.startsWith(root + "/")) return "~" + path.slice(root.length);
  return path.split("/").findLast((part) => part !== "") ?? "?";
}

const MAX_PLAN_BYTES = 8 * 1024 * 1024;
const NOT_REGULAR =
  "not a regular file; keep the plan itself in the plans dir, not a link, FIFO or device";

/**
 * At most `max` bytes from `fd`, or undefined past them: the cap holds even when the file grows
 * after it was opened. `read` is the `readSync` call, replaceable in tests.
 */
export function readBounded(
  fd: number,
  max: number,
  read: (fd: number, buffer: Buffer) => number = (file, buffer) => readSync(file, buffer),
): Buffer | undefined {
  const chunks: Buffer[] = [];
  let size = 0;
  for (;;) {
    const chunk = Buffer.alloc(Math.min(64 * 1024, max + 1 - size));
    const count = read(fd, chunk);
    if (count === 0) return Buffer.concat(chunks, size);
    chunks.push(chunk.subarray(0, count));
    size += count;
    if (size > max) return undefined;
  }
}

/** Regular files only, opened without following a symlink or blocking on a FIFO or device. */
function readRegular(path: string): { text: string } | { skip: string } {
  if (!lstatSync(path).isFile()) return { skip: NOT_REGULAR };
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!fstatSync(fd).isFile()) return { skip: NOT_REGULAR };
    const bytes = readBounded(fd, MAX_PLAN_BYTES);
    if (bytes === undefined) return { skip: `larger than ${MAX_PLAN_BYTES} bytes; split the plan` };
    return { text: utf8.decode(bytes) };
  } finally {
    closeSync(fd);
  }
}

/** The lenient Items table, and why it cannot be read in full (a plan with no table is fine). */
function itemsTable(text: string): { table?: Table; problem?: string } {
  let table: Table | undefined;
  try {
    table = parseTable(Buffer.from(blankIndentedHeadings(text), "utf8"), true);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { problem: reason.replace("Invalid Items table: ", "") };
  }
  const drift = table === undefined ? undefined : headerDrift(table);
  if (drift !== undefined) return { problem: drift };
  if (table === undefined)
    return text.split("\n").some((line) => line.trimStart().startsWith("|"))
      ? { problem: "no Items table inside a Current state section" }
      : {};
  const skipped = table.skipped ?? 0;
  const rows = `${skipped} row${skipped === 1 ? "" : "s"} wider or narrower than the header`;
  return skipped === 0 ? { table } : { table, problem: rows };
}

function readPlan(text: string, slug: string, maxChars: number, table: Table | undefined) {
  const view = pauseView(text);
  const keys = view.keys.includes("plan") ? ["plan"] : view.keys;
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

interface ReadPlans {
  plans: PlanInput[];
  notes: string[];
  /** Plans the local tick could not read or parse in full: it must defer to the LLM tick. */
  unparsed: string[];
}

const DEFER = "the local tick defers to the LLM tick until it is repaired";

/**
 * Plans in slug order. Each plan that is not a regular file, is unreadable (`pause_read_note`) or
 * whose Items table cannot be parsed in full becomes a note and an `unparsed` slug; a plan with
 * a partly read table still contributes the rows that were read.
 */
export function readPlans(dir: string, maxChars: number, home: string): ReadPlans {
  const read: ReadPlans = { plans: [], notes: [], unparsed: [] };
  const slugs = readdirSync(dir)
    .filter((name) => name.endsWith(".md") && !name.endsWith(".log.md"))
    .map((name) => name.slice(0, -3))
    .sort();
  for (const slug of slugs) {
    const path = join(dir, `${slug}.md`);
    const file = shown(safePath(path, home), 100);
    try {
      const opened = readRegular(path);
      if ("skip" in opened) throw new SkippedPlan(`skipped ${file}: ${opened.skip}`);
      const { table, problem } = itemsTable(opened.text);
      const plan = readPlan(opened.text, slug, maxChars, table);
      if (plan !== undefined) read.plans.push(plan);
      if (problem !== undefined)
        throw new SkippedPlan(`could not read the Items table in ${file} (${problem}); ${DEFER}`);
    } catch (error) {
      read.unparsed.push(slug);
      read.notes.push(
        error instanceof SkippedPlan
          ? error.message
          : `unreadable pause state in ${file}; restore file access or repair its pause record`,
      );
    }
  }
  return read;
}
