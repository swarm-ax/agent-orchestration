import { existsSync, realpathSync } from "node:fs";

import { scanPlan, scanPlanText } from "../commands/plans/plan-file.ts";
import { holdOf, pauseScope, readRecords } from "../commands/plans/records.ts";
import { itemsLayout, unescape, type Layout } from "../commands/plans/table.ts";
import { pythonRegex } from "../parity/regex.ts";
import {
  forgeRefNumber,
  isBareRefNumber,
  labels,
  pauseRepoOf,
  pauseView,
  refKey,
  sameRef,
} from "../plan-catalog/pauses.ts";
import type { ReadJournal } from "./host-watch.ts";
import { snapshotRefs } from "./thread-snapshot.ts";
import { PULL, PULL_URL } from "./verdict-subject.ts";

export { pauseView };

const PRINTABLE = pythonRegex(String.raw`^[\x20-\x7e]*\Z`);
const FIELD_CONTROL = pythonRegex(String.raw`[\x1c-\x1f]`);
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** Evaluates `orch_pause._matching_scope` when the plan has no thread snapshot; `null` on no
 * match, `undefined` when the plan cannot be evaluated cleanly here. */
export function exactHold(
  path: string,
  text: string,
  ref: string,
  own: boolean,
): string | null | undefined {
  if (ref.includes("://") && (ref.includes("?") || ref.includes("#") || ref.includes("@")))
    return undefined;
  if (FIELD_CONTROL.test(text)) return undefined;
  if (existsSync(`${path.slice(0, -".md".length)}.threads.json`)) return undefined;
  try {
    const plan = scanPlan(realpathSync.native(path));
    if (utf8.decode(plan.base.bytes) !== text) return undefined;
    const { records } = readRecords(plan);
    const layout = itemsLayout(plan);
    if (Array.from(records.keys()).some((key) => !PRINTABLE.test(key))) return undefined;
    if (layout !== undefined && !exactLayout(layout)) return undefined;
    const key = pauseScope(plan, layout, records, ref);
    if (key === undefined) return null;
    if (key === "plan" && !own) {
      const repo = pauseRepoOf(plan.plain, plan.span);
      const query = refKey(ref, repo);
      const refCol = layout?.columns.get("ref") ?? -1;
      const bare = isBareRefNumber(query);
      const matchesRow = (layout?.rows ?? []).some((row) => {
        for (const found of labels(row.id, unescape(row.cells[refCol] ?? ""), repo)) {
          if (found === query || (bare && forgeRefNumber(found) === query)) return true;
        }
        return false;
      });
      if (!matchesRow) return null;
    }
    return holdOf(path, key);
  } catch {
    return undefined;
  }
}

const ASCII_CELL = pythonRegex(String.raw`^[\x09\x20-\x7e]*\Z`);
const OPAQUE = pythonRegex(String.raw`^[A-Za-z0-9][A-Za-z0-9._#-]*\Z`);
const BARE = pythonRegex(String.raw`^#[1-9][0-9]{0,8}\Z`);
const ISSUE_URL = pythonRegex(
  String.raw`^https://github\.com/([a-z0-9-]+/[a-z0-9_.-]+)/issues/([1-9][0-9]{0,8})\Z`,
);
const SHORT_FORGE = pythonRegex(String.raw`^[a-z0-9][a-z0-9-]*/[a-z0-9_.-]+#([1-9][0-9]{0,8})\Z`);
const PLAN_REF = pythonRegex(String.raw`^plan:[A-Za-z0-9][A-Za-z0-9_.:-]*\Z`);

function exactLayout(layout: Layout): boolean {
  const refCol = layout.columns.get("ref") ?? -1;
  return (
    layout.columns.has("id") &&
    layout.head.every((cell) => PRINTABLE.test(cell)) &&
    layout.rows.every((row) => PRINTABLE.test(row.id) && ASCII_CELL.test(row.cells[refCol] ?? ""))
  );
}

function isScopeRef(ref: string): boolean {
  return (
    OPAQUE.test(ref) ||
    PULL.test(ref) ||
    PULL_URL.test(ref) ||
    ISSUE_URL.test(ref) ||
    SHORT_FORGE.test(ref) ||
    PLAN_REF.test(ref) ||
    BARE.test(ref)
  );
}

function refMatches(query: string, ref: string, bare: boolean, candidate: string): boolean {
  return (
    sameRef(query, candidate) ||
    (bare && candidate.endsWith(ref) && candidate.indexOf("#") === candidate.length - ref.length)
  );
}

function scopeMayHold(
  layout: Layout | undefined,
  keys: readonly string[],
  ref: string,
  repo: string | undefined,
  wholePlan: boolean,
): boolean {
  const query = refKey(ref, repo);
  // A bare dispatch ref may have a repository override at the entry point. Keep every
  // possible scope for its number, including a repository alias used as a literal key.
  const bare = isBareRefNumber(ref);
  const matches = (candidate: string): boolean => refMatches(query, ref, bare, candidate);
  const matched = new Set<string>();
  const refColumn = layout?.columns.get("ref") ?? -1;
  for (const row of layout?.rows ?? []) {
    const cell = unescape(row.cells[refColumn] ?? "");
    if (!PRINTABLE.test(row.id) || !PRINTABLE.test(cell)) return true;
    const ownLabels = labels(row.id, cell, repo);
    if (!Array.from(ownLabels).some(matches)) continue;
    if (wholePlan || keys.includes(`item ${row.id}`)) return true;
    for (const label of Array.from(ownLabels)) matched.add(label);
  }
  return (
    !wholePlan &&
    keys.some((key) => {
      if (!key.startsWith("ref ")) return false;
      const paused = refKey(key.slice(4), repo);
      return matched.has(paused) || matches(paused);
    })
  );
}

/** The ref-only path of Python's work_hold, with uncertain input left for Python. */
export function clearOfRef(
  path: string,
  text: string,
  keys: readonly string[],
  ref: string,
  own: boolean,
  journal?: ReadJournal,
): boolean {
  if (!isScopeRef(ref) || !keys.every((key) => PRINTABLE.test(key))) return false;
  // Field indentation uses Python whitespace when discovering the plan's repository.
  if (FIELD_CONTROL.test(text)) return false;
  const wholePlan = keys.includes("plan");
  if (own && wholePlan) return false;
  try {
    const threads = snapshotRefs(`${path.slice(0, -".md".length)}.threads.json`, journal);
    if (threads === undefined) return false;
    const plan = scanPlanText(text);
    const layout = itemsLayout(plan);
    if (layout && (!layout.columns.has("id") || !layout.head.every((cell) => PRINTABLE.test(cell))))
      return false;
    const repo = pauseRepoOf(plan.plain, plan.span);
    if (threads.length > 0) {
      const query = refKey(ref, repo);
      const bare = isBareRefNumber(ref);
      if (threads.some((childRef) => refMatches(query, ref, bare, refKey(childRef, repo))))
        return false;
    }
    return !scopeMayHold(layout, keys, ref, repo, wholePlan);
  } catch {
    return false;
  }
}
