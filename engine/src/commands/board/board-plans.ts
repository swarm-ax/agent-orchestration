// `orch.py board`'s reading of one plan (`_read_plan`, `_items_layout`, `_project_items`), and the
// batch tick's (`read_pause_plan`, `_item_rows`, `plan_holds`).
import { utf8 } from "../../host/text.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { scanFieldValues } from "../../plan-catalog/queries.ts";
import {
  defaultStatePrefixes,
  fold,
  stateKind as longestKind,
  type StatePrefixes,
} from "../../plan-catalog/states.ts";
import { owner, trimTicks } from "../../supervision/plan-fields.ts";
import { THREAD_ID_MAX } from "./args.ts";
import { boardPauseView, holdsOf } from "./board-plan-pauses.ts";
import { itemRows, type Row, type Use } from "./board-plan-table.ts";
import { planSnapshot } from "./sandbox.ts";

const REPO_FIELDS = new Set(["repo", "forge repo", "repository"]);
const REPORTS_TO = new Set(["reports to"]);
const FORGE_REPO = pythonRegex(String.raw`^[a-z0-9][a-z0-9-]*/[a-z0-9_.-]+\Z`, "iu");
const MAX_BYTES = 1024 * 1024;
/** `forge_batch_size`: the longest ref range `_forge_refs` expands. */
export const BATCH = 100;
const ITEM_ID = pythonRegex(String.raw`^[A-Za-z0-9][A-Za-z0-9._-]*\Z`);
const CLOSURE = pythonRegex(String.raw`^<!-- orch:closed [^ ]+ -->\Z`);
const DEFAULT = fold(defaultStatePrefixes);

export type Plan = {
  slug: string;
  span: boolean;
  closed: boolean;
  /** Undefined without an Items table. */
  rows: Row[] | undefined;
  owner: string | null;
  /** The plan names a repository, so Python would add its issue flow. */
  hasRepo: boolean;
  /** The plain lines up to the end of Current state; absent without that section. */
  head?: readonly string[];
  /** `_plan_repo` without a default repository. */
  repo: string | null;
  /** Single `Reports to` header value (trimmed of backticks), matching `orch_child_health`. */
  reportsTo: string | null;
  /** File modification time in seconds. */
  mtime: number;
  /** `plan_holds`; the board reads them for open plans only. */
  holds: string[];
  /** A record pauses the whole plan. */
  paused: boolean;
  /** The item IDs a pause record holds. */
  held: ReadonlySet<string>;
  itemHolds?: ReadonlyMap<string, string>;
  pauseReasons?: ReadonlyMap<string, string>;
};

export type { StatePrefixes, Row, Use };
export { harnessesOf } from "./board-plan-table.ts";

export function stateKind(state: string, folded: StatePrefixes = DEFAULT): string | undefined {
  return longestKind(state, folded);
}

function dependsOnSelf(row: Row, ids: ReadonlyMap<string, Row[]>): boolean {
  const pending = [...row.after];
  const seen = new Set<string>();
  for (let ref = pending.pop(); ref !== undefined; ref = pending.pop()) {
    if (ref === row.id) return true;
    const found = ids.get(ref);
    if (!seen.has(ref) && found?.length === 1) pending.push(...(found[0]?.after ?? []));
    seen.add(ref);
  }
  return false;
}

/** Reconciliation changes the ranking group, not the recorded state or dependency readiness. */
export function rankingDone(row: Row, lagging: ReadonlySet<string> | undefined): boolean {
  return row.group === "done" || (row.group !== "needs-owner" && lagging?.has(row.id) === true);
}

/** A row's own blockers, before its dependencies are looked at. */
function ownBlockers(
  row: Row,
  kind: string | undefined,
  ids: ReadonlyMap<string, Row[]>,
): string[] {
  const blockers: string[] = [];
  if (!ITEM_ID.test(row.id)) blockers.push("missing or invalid item ID");
  else if ((ids.get(row.id)?.length ?? 0) > 1) blockers.push(`duplicate item ID ${row.id}`);
  if (row.group === "needs-owner") blockers.push(row.decision ?? "owner decision");
  else if (row.needs === null) blockers.push("invalid Needs owner cell");
  if (kind === "blocked") blockers.push(row.state);
  if (kind === undefined) blockers.push("unrecognized state");
  if (new Set(row.after).size !== row.after.length) blockers.push("duplicate dependency");
  if (dependsOnSelf(row, ids)) blockers.push("dependency cycle");
  return blockers;
}

/** Recorded completion, including each prerequisite's own dependencies. */
function completed(candidates: readonly Row[]): Set<string> {
  let finished = new Set<string>();
  for (;;) {
    const complete = new Set(
      candidates.filter((row) => row.after.every((dep) => finished.has(dep))).map((row) => row.id),
    );
    if (complete.size === finished.size) return finished;
    finished = complete;
  }
}

function addDependencyBlockers(
  row: Row,
  ids: ReadonlyMap<string, Row[]>,
  finished: ReadonlySet<string>,
): void {
  for (const dep of new Set(row.after)) {
    const matches = ids.get(dep) ?? [];
    if (matches.length === 0 || !ITEM_ID.test(dep))
      row.blockers.push(`missing dependency ${dep === "" ? "?" : dep}`);
    else if (matches.length !== 1) row.blockers.push(`ambiguous dependency ${dep}`);
    else if (!finished.has(dep)) {
      const state = matches[0]?.state ?? "";
      row.blockers.push(`${dep} (${state === "" ? "unfinished" : state})`);
    }
  }
  if (row.blockers.length > 0) row.readiness = "blocked";
}

/** `_project_items`: group, readiness and blockers of each row. */
function project(rows: readonly Row[], folded: StatePrefixes): void {
  const ids = new Map<string, Row[]>();
  for (const row of rows) ids.set(row.id, [...(ids.get(row.id) ?? []), row]);
  const candidates: Row[] = [];
  for (const row of rows) {
    const kind = stateKind(row.state, folded);
    const group = row.needs === true || kind === "needs-owner" ? "needs-owner" : kind;
    row.group =
      group === "needs-owner" || group === "in-progress" || group === "done" ? group : "pending";
    row.blockers = ownBlockers(row, kind, ids);
    row.readiness = kind === "done" ? "finished" : kind === "in-progress" ? "active" : "ready";
    if (kind === "done" && row.blockers.length === 0) candidates.push(row);
  }
  const finished = completed(candidates);
  for (const row of rows) addDependencyBlockers(row, ids, finished);
}

/** `_plan_repo` of the plan's text up to the end of Current state. */
function planRepo(last: string | undefined): string | null {
  const name = trimTicks(last ?? "");
  const tail = name.split("/")[1];
  return FORGE_REPO.test(name) && tail !== "." && tail !== ".." ? name.toLowerCase() : null;
}

/** `read_pause_plan` of one regular file; a link itself and odd bytes defer. */
export function readBoardPlan(
  path: string,
  slug: string,
  use: Use = "board",
  folded: StatePrefixes = DEFAULT,
  locale: Readonly<Record<string, string | undefined>> = {},
): Plan {
  const { bytes, mtime } = planSnapshot(path, MAX_BYTES);
  const text = utf8.decode(bytes);
  const view = boardPauseView(text, use, locale);
  const plan: Plan = {
    slug,
    span: false,
    closed: false,
    rows: undefined,
    owner: null,
    hasRepo: false,
    repo: null,
    reportsTo: null,
    mtime,
    holds: [],
    paused: false,
    held: new Set(),
  };
  if (view.span === undefined) return plan;
  const [start, end] = view.span;
  const head = view.plain.slice(0, end);
  plan.span = true;
  plan.head = head;
  plan.closed = view.plain.slice(start + 1, end).some((line) => CLOSURE.test(line));
  plan.rows = itemRows(view.plain, view.span, use);
  plan.owner = owner(view.plain, end, THREAD_ID_MAX);
  const repos = scanFieldValues(head, REPO_FIELDS);
  plan.hasRepo = repos.length > 0;
  plan.repo = planRepo(repos.at(-1));
  const reports = scanFieldValues(head, REPORTS_TO);
  plan.reportsTo = reports.length === 1 ? trimTicks(reports[0] ?? "") : null;
  if (use !== "tick") project(plan.rows ?? [], folded);
  if (use === "tick" || !plan.closed) holdsOf(plan, text, view, use);
  return plan;
}

export { seconds } from "./board-plan-time.ts";
/** Python :g for a nonnegative age already rounded to hundredths of an hour.
 * Six significant digits fit below 10,000. Above that, inspect enough decimal
 * places to distinguish a binary64 neighbour of a half step from an exact tie. */
export function ageText(age: number): string {
  if (age < 1e4) return String(age);
  const [mantissa = "", power = "0"] = age.toExponential(20).split("e");
  const digits = mantissa.replace(".", "");
  let first = Number(digits.slice(0, 6));
  const rest = digits.slice(6);
  const halfStep = "500000000000000";
  if (rest > halfStep || (rest === halfStep && first % 2 === 1)) first++;
  let exponent = Number(power);
  if (first === 1_000_000) {
    first = 100_000;
    exponent++;
  }
  if (exponent < 6) return String(first / 10 ** (5 - exponent));
  return String(first / 100_000) + "e+" + String(exponent).padStart(2, "0");
}
