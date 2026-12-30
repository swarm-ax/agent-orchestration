// Plan reading for the local tick: the inputs `_conversation_observations` reads in
// skills/agent-orchestration/scripts/orch_snapshot.py, built on the plan-catalog kernels.
// Fail visible: a plan the catalog parser cannot read in full (no Items table inside a Current
// state section, a rejected layout such as a second Current state or Items table, rows skipped
// for their width, or a header Python's `_items_layout` maps to other columns) is a note and an
// `unparsed` slug, and the tick defers to the LLM; this covers the layouts where the parser and
// Python's `_items_layout` differ. Plans are read only
// from regular files up to 8 MiB, never through a symlink or from a FIFO or device. The owner
// comes only from `Owner thread:`, not from a legacy `<slug>.threads.json`; the repository only
// from Current state `Repo:` / `Repository:` (digest grouping, never a decision). The plan index
// (plan-index.ts) reuses the per-file reader.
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

import { parseReadinessTable, pyLinesOf, type Table } from "../plan-catalog/boundary.ts";
import { heldItems, pauseView } from "../plan-catalog/pauses.ts";
import { blankIndentedHeadings, trimNoBom } from "../plan-catalog/queries.ts";
import { headerDrift } from "./columns.ts";
import type { PlanInput } from "./model.ts";
import { hold, items, owner, refState, repo } from "./plan-fields.ts";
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
export function readRegular(path: string, max: number): { bytes: Buffer } | { skip: string } {
  if (!lstatSync(path).isFile()) return { skip: NOT_REGULAR };
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!fstatSync(fd).isFile()) return { skip: NOT_REGULAR };
    const bytes = readBounded(fd, max);
    return bytes === undefined ? { skip: `larger than ${max} bytes` } : { bytes };
  } finally {
    closeSync(fd);
  }
}

/** The lenient Items table, and why it cannot be read in full (a plan with no table is fine). */
function itemsTable(text: string): { table?: Table; problem?: string } {
  let table: Table | undefined;
  try {
    table = parseReadinessTable(Buffer.from(blankIndentedHeadings(text), "utf8"));
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { problem: reason.replace("Invalid Items table: ", "") };
  }
  const drift = table === undefined ? undefined : headerDrift(table);
  if (drift !== undefined) return { problem: drift };
  if (table === undefined)
    return pyLinesOf(text).some((line) => trimNoBom(line.text).startsWith("|"))
      ? { problem: "no Items table inside a Current state section" }
      : {};
  if (!table.columns.some((col) => col.key === "id")) {
    return { problem: "no ID column in Items table" };
  }
  const skipped = table.skipped ?? 0;
  const rows = `${skipped} row${skipped === 1 ? "" : "s"} wider or narrower than the header`;
  return skipped === 0 ? { table } : { table, problem: rows };
}

function planOf(
  text: string,
  slug: string,
  maxChars: number,
  table: Table | undefined,
): PlanInput | undefined {
  const view = pauseView(text);
  const keys = view.keys.includes("plan") ? ["plan"] : view.keys;
  const order = table === undefined ? [] : [...table.rows.keys()];
  const held = heldItems(text, table === undefined ? {} : refState(table), order);
  const rows = table === undefined ? [] : items(table, held);
  if (rows.length === 0 && keys.length === 0) return undefined;
  const span = view.span;
  return {
    slug,
    owner: span === undefined ? null : owner(view.plain, span[1], maxChars),
    holds: keys.map((key) => hold(slug, key)),
    planHeld: view.keys.includes("plan"),
    items: rows,
    repo: span === undefined ? null : repo(view.plain, span),
  };
}

/** One plan file: its plan, if any, and the note that marks it unparsed. */
export interface PlanFile {
  plan?: PlanInput;
  note?: string;
}

const DEFER = "the local tick defers to the LLM tick until it is repaired";
const unreadable = (file: string) =>
  `unreadable pause state in ${file}; restore file access or repair its pause record`;

/** How notes name a plan file: `~`-relative under the home folder, at most 100 code points. */
export const planLabel = (path: string, home: string): string => shown(safePath(path, home), 100);

/** A plan file's bytes, or the note that marks it unparsed when it cannot be read safely. */
export function planBytes(path: string, file: string): { bytes: Buffer } | PlanFile {
  try {
    const read = readRegular(path, MAX_PLAN_BYTES);
    if ("bytes" in read) return { bytes: read.bytes };
    const why = read.skip === NOT_REGULAR ? NOT_REGULAR : `${read.skip}; split the plan`;
    return { note: `skipped ${file}: ${why}` };
  } catch {
    return { note: unreadable(file) };
  }
}

/** One plan from its bytes; a table read only in part still gives the rows that were read. */
export function readPlan(bytes: Buffer, slug: string, maxChars: number, file: string): PlanFile {
  try {
    const text = utf8.decode(bytes);
    const { table, problem } = itemsTable(text);
    const plan = planOf(text, slug, maxChars, table);
    const read: PlanFile = plan === undefined ? {} : { plan };
    if (problem !== undefined)
      read.note = `could not read the Items table in ${file} (${problem}); ${DEFER}`;
    return read;
  } catch {
    return { note: unreadable(file) };
  }
}

/** The plan slugs of a plans dir listing, sorted: `<slug>.md` files, not `.log.md`. */
export const planSlugs = (names: readonly string[]): string[] =>
  names
    .filter((name) => name.endsWith(".md") && !name.endsWith(".log.md"))
    .map((name) => name.slice(0, -3))
    .sort();

interface ReadPlans {
  plans: PlanInput[];
  notes: string[];
  /** Plans the local tick could not read or parse in full: it must defer to the LLM tick. */
  unparsed: string[];
}

const DISPATCH_PREFIXES = ["launch-", "complete-", "milestone-"];
const RETIRED_REASONS = new Set(["item closed", "no child found"]);
const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function isDispatchKey(key: string): boolean {
  const prefix = DISPATCH_PREFIXES.find((p) => key.startsWith(p));
  if (prefix === undefined || key.length !== prefix.length + 32) return false;
  for (let i = prefix.length; i < key.length; i++) {
    const code = key.charCodeAt(i);
    if (!((code >= 48 && code <= 57) || (code >= 97 && code <= 102))) return false;
  }
  return true;
}

function isValidMilestoneFields(record: Record<string, unknown>): boolean {
  return (
    typeof record.report === "boolean" &&
    isPlainObject(record.event) &&
    isPlainObject(record.before) &&
    isPlainObject(record.changes)
  );
}

/** Match Python `_dispatch_receipts` validation for every receipt entry. */
function isValidDispatchReceipt(key: string, record: unknown): record is Record<string, unknown> {
  if (!isDispatchKey(key) || !isPlainObject(record)) return false;
  for (const field of ["item", "step", "state"]) {
    if (typeof record[field] !== "string") return false;
  }
  for (const field of ["thread", "harness", "run", "repo"]) {
    if (Object.hasOwn(record, field) && typeof record[field] !== "string") return false;
  }
  if (key.startsWith("milestone-") && !isValidMilestoneFields(record)) return false;
  if (Object.hasOwn(record, "applied") && typeof record.applied !== "boolean") return false;
  if (
    Object.hasOwn(record, "retired") &&
    (typeof record.retired !== "string" || !RETIRED_REASONS.has(record.retired))
  )
    return false;
  if (
    key.startsWith("complete-") &&
    (typeof record.target !== "string" || typeof record.thread !== "string")
  )
    return false;
  return true;
}

/** Read `<planPath>.dispatch.json` following symlinks like Python `_read_json`. */
function readDispatchBytes(dispatch: string): { bytes: Buffer } | "missing" | "unreadable" {
  let fd: number;
  try {
    fd = openSync(dispatch, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unreadable";
  }
  try {
    if (!fstatSync(fd).isFile()) return "unreadable";
    const bytes = readBounded(fd, MAX_PLAN_BYTES);
    return bytes === undefined ? "unreadable" : { bytes };
  } catch {
    return "unreadable";
  } finally {
    closeSync(fd);
  }
}

/** Unsettled item IDs from `<planPath>.dispatch.json`, matching Python `_dispatch_receipts` + `_unsettled_dispatch`. */
export function reservedItems(path: string): string[] | "unreadable" {
  const read = readDispatchBytes(`${path}.dispatch.json`);
  if (read === "missing") return [];
  if (read === "unreadable") return "unreadable";
  let data: unknown;
  try {
    data = JSON.parse(utf8.decode(read.bytes));
  } catch {
    return "unreadable";
  }
  if (!isPlainObject(data)) return "unreadable";
  const ids = new Set<string>();
  for (const [key, record] of Object.entries(data)) {
    if (!isValidDispatchReceipt(key, record)) return "unreadable";
    if (Object.hasOwn(record, "thread") || Object.hasOwn(record, "retired")) continue;
    const item = record.item;
    if (typeof item === "string" && item !== "") ids.add(item);
  }
  return [...ids];
}

/** Return `plan` with `reserved` set in `PlanInput`'s declared key order (avoids `SC6014`). */
export function withReserved(
  plan: PlanInput,
  reserved: readonly string[] | "unreadable",
): PlanInput {
  if (reserved !== "unreadable" && reserved.length === 0) return plan;
  return {
    slug: plan.slug,
    owner: plan.owner,
    ...(plan.holds === undefined ? {} : { holds: plan.holds }),
    ...(plan.planHeld === undefined ? {} : { planHeld: plan.planHeld }),
    ...(reserved === "unreadable" ? { dispatchUnreadable: true } : { reserved }),
    items: plan.items,
    ...(plan.repo === undefined ? {} : { repo: plan.repo }),
  };
}

/**
 * Plans in slug order. Each plan that is not a regular file, is unreadable (`pause_read_note`) or
 * whose Items table cannot be parsed in full becomes a note and an `unparsed` slug; a plan with
 * a partly read table still contributes the rows that were read. Dispatch receipts are read lazily
 * via `reservedItems` / `readyItemIdsForPath`, never on the tick/supervise index path.
 */
export function readPlans(
  dir: string,
  maxChars: number,
  home: string,
  onPlan?: (plan: PlanInput, path: string, bytes: Buffer) => void,
): ReadPlans {
  const read: ReadPlans = { plans: [], notes: [], unparsed: [] };
  for (const slug of planSlugs(readdirSync(dir))) {
    const path = join(dir, `${slug}.md`);
    const file = planLabel(path, home);
    const got = planBytes(path, file);
    const plan = "bytes" in got ? readPlan(got.bytes, slug, maxChars, file) : got;
    if (plan.plan !== undefined && "bytes" in got) {
      read.plans.push(plan.plan);
      onPlan?.(plan.plan, path, got.bytes);
    }
    if (plan.note === undefined) continue;
    read.unparsed.push(slug);
    read.notes.push(plan.note);
  }
  return read;
}
