// `orch.py board`'s reading of one plan (`_read_plan`, `_items_layout`, `_project_items`), and the
// batch tick's (`read_pause_plan`, `_item_rows`, `plan_holds`). It takes the common table shape
// only: anything Python would read in a way not ported here defers.
import { printable, pyPrintable, utf8 } from "../../host/text.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { heldItems, itemPauseReasons, pauseView } from "../../plan-catalog/pauses.ts";
import { scanFieldValues, trimNoBom } from "../../plan-catalog/queries.ts";
import {
  defaultStatePrefixes,
  fold,
  stateKind as longestKind,
  type StatePrefixes,
} from "../../plan-catalog/states.ts";
import { hold, owner, refsState, trimTicks } from "../../supervision/plan-fields.ts";
import { parseInstant } from "../../supervision/text.ts";
import { deferNow } from "../selection/types.ts";
import { THREAD_ID_MAX } from "./args.ts";
import { planSnapshot } from "./sandbox.ts";

const HARNESS = pythonRegex(String.raw`^[a-z0-9][a-z0-9._-]*\Z`);
const REPO_FIELDS = new Set(["repo", "forge repo", "repository"]);
const REPORTS_TO = new Set(["reports to"]);
const FORGE_REPO = pythonRegex(String.raw`^[a-z0-9][a-z0-9-]*/[a-z0-9_.-]+\Z`, "iu");
/** A `ref ` pause record without a ref, which Python matches against the plan itself. */
const BLANK_REF = pythonRegex(String.raw`^ref \s*\Z`, "u");
/** What `json.loads` reads as a number and `JSON.parse` rejects. */
export const NONFINITE = pythonRegex(String.raw`NaN|Infinity`);
const INSTANT = pythonRegex(
  String.raw`^[0-9]{4}-[0-9]{2}-[0-9]{2}(?:[T ](?:[01][0-9]|2[0-3]):[0-5][0-9](?::[0-5][0-9](?:\.[0-9]{1,6})?)?(?:Z|[+-](?:[01][0-9]|2[0-3]):[0-5][0-9])?)?\Z`,
);
/** `fromisoformat` needs a leading year, so only these may parse outside `INSTANT`. */
const YEARED = pythonRegex(String.raw`^[0-9]{4}`);
const PLAN_LAYOUT = pythonRegex(String.raw`[\t\r\n]`, "g");
// Pause labels can reach urlsplit, whose NFKC authority validation is not in the port.
const PAUSE_HOST = pythonRegex(
  String.raw`(?:^|[,\s])[a-z][a-z0-9+.-]*://[^/?#\s]*[^\x00-\x7f]`,
  "i",
);
const MAX_BYTES = 1024 * 1024;
/** `forge_batch_size`: the longest ref range `_forge_refs` expands. */
export const BATCH = 100;
const HEADERS = new Map([
  ["id", "id"],
  ["item id", "id"],
  ["item", "item"],
  ["state", "state"],
  ["pr / issue", "ref"],
  ["needs owner", "owner"],
  ["note", "note"],
  ["notes", "note"],
  ["after", "after"],
  ["depends on", "after"],
  ["updated", "updated"],
  ["threads", "threads"],
  ["thread harnesses", "harnesses"],
  ["decisions", "decisions"],
  // Only owner delivery and recorded answers read these two, and both already defer.
  ["asked at", "asked"],
  ["rejected decisions", "rejected"],
]);
/** `_ITEM_COLS`: another header one of these matches is a column Python reads and this does not. */
const CLAIMED = pythonRegex(
  String.raw`\b(?:needs owner|id|item|program|work|what|change|state|status|pr|issue|ref|link|notes?|after|depends on|updated|threads?|harnesses|decisions|failure class|asked at)\b`,
);
const PIPE = pythonRegex(String.raw`(?<!\\)((?:\\\\)*)\|`);
const ESCAPED = pythonRegex(String.raw`\\([\\|])`);
const SEPARATOR = pythonRegex(String.raw`^:?-+:?\Z`);
const OWNER_CELL = pythonRegex(String.raw`^(?:(no)|yes\s*:\s*(\S.*))\Z`, "i");
const ITEM_ID = pythonRegex(String.raw`^[A-Za-z0-9][A-Za-z0-9._-]*\Z`);
const CLOSURE = pythonRegex(String.raw`^<!-- orch:closed [^ ]+ -->\Z`);
const DEFAULT = fold(defaultStatePrefixes);

export type Row = {
  id: string;
  item: string;
  note?: string;
  state: string;
  ref: string;
  decision: string | null;
  after: string[];
  updated: string;
  needs: boolean | null;
  problem: string;
  group: string;
  readiness: string;
  blockers: string[];
  threads: string[];
  decisions: string;
  asked: string;
  rejected: string;
  decisionsCol: boolean;
  askedCol: boolean;
  /** `thread_harnesses`: the valid tag of each of the row's threads that has one. */
  harnesses: Record<string, string>;
  /** Raw `Thread harnesses` cell kept unparsed in `board` mode until an alert matches. */
  harnessesRaw?: string;
};
export type Use = "board" | "board-json" | "tick" | "backlog";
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
  pauseReasons?: ReadonlyMap<string, string>;
};

export type { StatePrefixes };

/** `_state_kind` over the folded prefixes; text that only Python's casefold reads defers. */
export function stateKind(state: string, folded: StatePrefixes = DEFAULT): string | undefined {
  if (state.toUpperCase().toLowerCase() !== state.toLowerCase()) deferNow("casefold needs Python");
  return longestKind(state, folded);
}

function cells(line: string): string[] {
  const parts = trimNoBom(line).split(PIPE);
  const found: string[] = [];
  for (let at = 0; at < parts.length; at += 2)
    found.push(trimNoBom((parts[at] ?? "") + (parts[at + 1] ?? "")));
  return parts[0] === "" ? found.slice(1, found.length - (parts.at(-1) === "" ? 1 : 0)) : found;
}

const list = (value: string): string[] => (value === "" ? [] : value.split(",").map(trimNoBom));

/** `_items_layout`'s thread harnesses: a JSON object's valid tags for the row's own threads. */
export function harnessesOf(raw: string, threads: readonly string[]): Record<string, string> {
  if (raw === "") return {};
  let stored: unknown;
  try {
    stored = JSON.parse(raw);
  } catch {
    return NONFINITE.test(raw) ? deferNow("harness cell needs Python") : {};
  }
  if (typeof stored !== "object" || stored === null || Array.isArray(stored)) return {};
  const tags = stored as Record<string, unknown>;
  return Object.fromEntries(
    threads.flatMap((tid) => {
      const tag = Object.hasOwn(tags, tid) ? tags[tid] : undefined;
      return typeof tag === "string" && HARNESS.test(tag) ? [[tid, tag] as const] : [];
    }),
  );
}

function rowOf(values: readonly string[], columns: ReadonlyMap<string, number>, use: Use): Row {
  const cell = (key: string): string =>
    (values[columns.get(key) ?? -1] ?? "").split(ESCAPED).join("");
  if ((use === "board" || use === "board-json") && cell("updated").includes("W"))
    deferNow("week date needs Python");
  const owned = OWNER_CELL.exec(cell("owner"));
  const id = cell("id");
  const threads = list(cell("threads"));
  const rawHarnesses = cell("harnesses");
  return {
    id,
    item: cell("item") || id,
    note: cell("note"),
    state: cell("state"),
    ref: cell("ref"),
    decision: owned?.[2] ?? null,
    after: list(cell("after")),
    updated: cell("updated"),
    needs: owned === null ? null : owned[1] === undefined,
    problem: owned === null ? cell("owner") : "",
    group: "",
    readiness: "",
    blockers: [],
    decisions: cell("decisions"),
    asked: cell("asked"),
    rejected: cell("rejected"),
    decisionsCol: columns.has("decisions"),
    askedCol: columns.has("asked"),
    threads,
    harnesses: use === "backlog" || use === "board" ? {} : harnessesOf(rawHarnesses, threads),
    ...(use === "board" && rawHarnesses !== "" ? { harnessesRaw: rawHarnesses } : {}),
  };
}

/** `_items_layout`: the first table in the span whose header names "Needs owner". */
function itemRows(
  lines: readonly string[],
  start: number,
  end: number,
  use: Use,
): Row[] | undefined {
  const isRow = (at: number) => at < end && trimNoBom(lines[at] ?? "").startsWith("|");
  for (let at = start; at < end; at++) {
    const head = isRow(at) ? cells(lines[at] ?? "").map((name) => name.toLowerCase()) : [];
    if (!head.includes("needs owner")) continue;
    const columns = new Map<string, number>();
    for (const [index, name] of head.entries()) {
      const key = HEADERS.get(name);
      if (key === undefined) {
        if (CLAIMED.test(name)) deferNow("column needs Python");
      } else if (columns.has(key)) deferNow("repeated column needs Python");
      else columns.set(key, index);
    }
    if (!columns.has("id")) deferNow("legacy table needs Python");
    const rows: Row[] = [];
    for (let next = at + 1; isRow(next); next++) {
      const values = cells(lines[next] ?? "");
      const ruled = values.length > 0 && values.every((value) => SEPARATOR.test(value));
      if (next === at + 1 && ruled) continue;
      if (values.length !== head.length) deferNow("row width needs Python");
      rows.push(rowOf(values, columns, use));
    }
    return rows;
  }
  return undefined;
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

/** `_records`: a pause record `orch_pause.py` would reject is the tick's unreadable note. */
function tickView(text: string): ReturnType<typeof pauseView> {
  try {
    return pauseView(text);
  } catch {
    return deferNow("pause state needs Python");
  }
}

/** `_plan_repo` of the plan's text up to the end of Current state. */
function planRepo(last: string | undefined): string | null {
  const name = trimTicks(last ?? "");
  const tail = name.split("/")[1];
  return FORGE_REPO.test(name) && tail !== "." && tail !== ".." ? name.toLowerCase() : null;
}

/**
 * `plan_holds`, and `plan_hold(plan, ref=<item ID>)` for each row. `heldItems` takes one PR / issue
 * cell per ID, so repeated IDs whose cells differ defer.
 */
function holdsOf(plan: Plan, text: string, keys: readonly string[], use: Use): void {
  if (keys.length === 0) return;
  const refs = new Map<string, string | undefined>();
  for (const row of plan.rows ?? []) {
    if ((refs.get(row.id) ?? row.ref) !== row.ref)
      deferNow("pause records over repeated item IDs need Python");
    refs.set(row.id, row.ref);
  }
  plan.paused = keys.includes("plan");
  plan.holds = (plan.paused ? ["plan"] : keys).map((key) => hold(plan.slug, key));
  const odd = () =>
    keys.some((key) => BLANK_REF.test(key)) || [...refs.keys()].some((id) => !ITEM_ID.test(id));
  if (use !== "tick" && odd()) deferNow("pause records over this plan need Python");
  const state = refsState([...refs]);
  if (use === "backlog") {
    const labels = [...keys, ...(plan.rows ?? []).map((row) => row.ref)];
    if (labels.some((label) => PAUSE_HOST.test(label))) deferNow("plan pause URL needs Python");
    plan.pauseReasons = itemPauseReasons(text, state, [...refs.keys()], plan.repo);
  } else plan.held = heldItems(text, state, [...refs.keys()]);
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
  if (use === "backlog") {
    // The opaque set adds no whitespace. Of the ASCII controls, the reader models tab, CR and LF.
    if (!pyPrintable(text.replace(PLAN_LAYOUT, ""))) deferNow("plan text needs Python");
    printable(text, locale);
  }
  const view = use === "tick" ? tickView(text) : pauseView(text);
  // JSON decoding can introduce characters absent from the plan's literal text.
  if (use === "backlog" && view.keys.some((key) => !pyPrintable(printable(key, locale))))
    deferNow("plan text needs Python");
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
  plan.rows = itemRows(view.plain, start, end, use);
  plan.owner = owner(view.plain, end, THREAD_ID_MAX);
  const repos = scanFieldValues(head, REPO_FIELDS);
  plan.hasRepo = repos.length > 0;
  plan.repo = planRepo(repos.at(-1));
  const reports = scanFieldValues(head, REPORTS_TO);
  plan.reportsTo = reports.length === 1 ? trimTicks(reports[0] ?? "") : null;
  if (use !== "tick") project(plan.rows ?? [], folded);
  if (use === "tick" || !plan.closed) holdsOf(plan, text, view.keys, use);
  return plan;
}

/** An instant in seconds, as `_ts` reads it (naive means UTC); Python has no year 0. */
export function seconds(value: string): number | undefined {
  if (value.startsWith("0000")) return undefined;
  if (!INSTANT.test(value))
    return YEARED.test(value) ? deferNow("timestamp form needs Python") : undefined;
  const at = parseInstant(value);
  return at === undefined ? undefined : at.micros / 1e6;
}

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
