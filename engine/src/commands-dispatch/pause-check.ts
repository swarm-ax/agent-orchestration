import { join } from "node:path";

import { planFile, plansEntries } from "../commands/board/sandbox.ts";
import { scanPlan, scanPlanText } from "../commands/plans/plan-file.ts";
import { itemsLayout, unescape, type Layout } from "../commands/plans/table.ts";
import { pythonRegex } from "../parity/regex.ts";
import {
  isBareRefNumber,
  labels,
  pauseRepoOf,
  pauseView,
  refKey,
  sameRef,
} from "../plan-catalog/pauses.ts";
import { existsSync, lstatSync, readRegularFile, realpathSync, statSync } from "../regular-file.ts";
import { watchPlansDir, type ReadJournal } from "./host-watch.ts";
import { deferNow } from "./result.ts";
import { PULL, PULL_URL } from "./verdict-subject.ts";

const MARKER = "<!-- orch:paused ";
const MARKER_LINE = pythonRegex(String.raw`(?:^|[\r\n])<!-- orch:paused `);
// `owner/repo#N`, or `#N`, which Python reads in the plan's repository.
const CANONICAL = pythonRegex(
  String.raw`^ref (?:[a-z0-9][a-z0-9-]*/[a-z0-9_.-]+)?#([1-9][0-9]*)\Z`,
);
// Python reads the digits around these as one number: a link's end, or a tab a URL parser drops.
const SIMPLE_LABEL = pythonRegex(String.raw`^[a-z][a-z0-9_-]*\Z`);
const GENERATED_ID = pythonRegex(String.raw`^i-[0-9a-f]{8}(?:-[0-9]+)?\Z`);
const JOINS = pythonRegex(String.raw`\)[0-9]|[0-9]\t+[0-9]`);
// `_ref_key` leaves a ref of these characters as it is, and a link or qualified ref reads as one with
// a `/` or a leading `#`: Python matches such a ref by equality only.
const OPAQUE = pythonRegex(String.raw`^[A-Za-z0-9][A-Za-z0-9._#-]*\Z`);
const localRef = (ref: string, number: string | undefined, wanted: string | undefined): boolean =>
  (number === undefined && wanted !== undefined) || PULL.test(ref);
// Text that this port and Python strip and split the same way.
const PRINTABLE = pythonRegex(String.raw`^[\x20-\x7e]*\Z`);
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** The plan's text, as `open` follows links; `undefined` when a link leads nowhere. */
function planText(path: string): string | undefined {
  try {
    const info = statSync(path, { throwIfNoEntry: false });
    if (info === undefined) return undefined;
    if (!info.isFile()) return deferNow("plan is not a plain file");
    return utf8.decode(readRegularFile(path));
  } catch {
    return deferNow("plan is not readable UTF-8");
  }
}

const NEWLINE = pythonRegex(String.raw`\r\n|\r|\n`);
const spells = (value: string): RegExp => pythonRegex(String.raw`(?<![0-9])0*${value}(?![0-9])`);

/** Every plan of the folder with its text. */
export function planTexts(
  folder: string,
  journal?: ReadJournal,
): { name: string; path: string; real: string; text: string }[] {
  const found: { name: string; path: string; real: string; text: string }[] = [];
  const dir = journal?.readDir(folder);
  if (dir?.kind === "dangling") return deferNow("unreadable plans folder");
  const names = dir === undefined ? plansEntries(folder) : dir.kind === "dir" ? dir.entries : [];
  for (const name of names?.filter(planFile) ?? []) {
    const path = join(folder, name);
    const read = journal?.readFile(path);
    if (read !== undefined && read.kind !== "file") deferNow("plan changed");
    let text: string | undefined;
    try {
      text = read === undefined ? planText(path) : utf8.decode(read.bytes);
    } catch {
      return deferNow("plan is not readable UTF-8");
    }
    if (text !== undefined) found.push({ name, path, real: read?.real ?? path, text });
  }
  return found;
}

/** Whether the paused plan at `path` could hold the item: a pull request's `number`, or the one a
 * ref names, or a label. */
function mayHold(
  path: string,
  text: string,
  keys: readonly string[],
  number: string | undefined,
  local: boolean,
  simpleLabel: boolean,
  spelled: (text: string) => boolean,
): boolean {
  let lines: readonly string[];
  try {
    const plan = scanPlan(realpathSync.native(path));
    if (utf8.decode(plan.base.bytes) !== text) return true;
    const layout = itemsLayout(plan);
    if (
      local &&
      layout?.columns.has("id") === true &&
      !existsSync(`${path.slice(0, -".md".length)}.threads.json`) &&
      keys.every((key) => {
        if (!key.startsWith("item ") || GENERATED_ID.test(key.slice(5))) return false;
        const paused = layout.rows.filter((row) => row.id === key.slice(5));
        const line = plan.lines[paused[0]?.line ?? -1] ?? "";
        return paused.length === 1 && !JOINS.test(line) && !spelled(line);
      })
    )
      return false;
    lines = plan.plain.filter((line) => !line.startsWith(MARKER));
  } catch {
    return true;
  }
  if (existsSync(`${path.slice(0, -".md".length)}.threads.json`)) return true;
  if (lines.some((line) => JOINS.test(line))) return true;
  const rows = lines.filter(spelled);
  return keys.some((key) => {
    if (!key.startsWith("ref ")) return spelled(key) || rows.length > 0;
    const other = CANONICAL.exec(key)?.[1];
    // A row carries a ref record when it spells the record's number too.
    if (other === undefined) return !simpleLabel || spelled(key) || rows.length > 0;
    return (
      other === number || (!local && rows.length > 0) || rows.some((row) => spells(other).test(row))
    );
  });
}

/** Whether the paused plan at `path` could hold a ref that names neither. Unless it is `OPAQUE` it
 * could; else when a record or a row spells it, or
 * the table has no ID column and Python derives the generated ID that the ref is. */
function mayEqual(path: string, text: string, keys: readonly string[], ref: string): boolean {
  if (!OPAQUE.test(ref)) return true;
  if (existsSync(`${path.slice(0, -".md".length)}.threads.json`)) return true;
  if (keys.some((key) => key.startsWith("ref ") && key.slice(4).includes(ref))) return true;
  const lower = ref.toLowerCase();
  const lines = text.split(NEWLINE).filter((line) => !line.startsWith(MARKER));
  if (lines.some((line) => line.toLowerCase().includes(lower))) return true;
  if (!GENERATED_ID.test(ref)) return false;
  try {
    return itemsLayout(scanPlan(realpathSync.native(path)))?.columns.has("id") !== true;
  } catch {
    return true;
  }
}

const BARE = pythonRegex(String.raw`^#[1-9][0-9]{0,8}\Z`);
const ISSUE_URL = pythonRegex(
  String.raw`^https://github\.com/([a-z0-9-]+/[a-z0-9_.-]+)/issues/([1-9][0-9]{0,8})\Z`,
);
const SHORT_FORGE = pythonRegex(String.raw`^[a-z0-9][a-z0-9-]*/[a-z0-9_.-]+#([1-9][0-9]{0,8})\Z`);
const PLAN_REF = pythonRegex(String.raw`^plan:[A-Za-z0-9][A-Za-z0-9_.:-]*\Z`);
const FIELD_CONTROL = pythonRegex(String.raw`[\x1c-\x1f]`);
const SUSPICIOUS_REPO = pythonRegex(
  String.raw`[/\\]|^\.|^t3-[a-f0-9]{6,}$|^wt(?:-|$)|-[a-f0-9]{8,}$`,
  "i",
);
const WORK_TYPE = pythonRegex(String.raw`^[a-z][a-z0-9_-]*\Z`);
const SNAPSHOT_STATES = new Set([
  "queued",
  "running",
  "waiting",
  "idle",
  "held",
  "quota",
  "closed",
  "complete",
  "completed",
  "done",
  "landed",
  "merged",
  "cancelled",
  "canceled",
  "aborted",
]);
const SNAPSHOT_ROLES = new Set(["implementer", "reviewer", "orchestrator"]);
const SNAPSHOT_WAIT_KINDS = new Set(["command", "approval", "provider-reset"]);

function refNumberOf(ref: string): string | undefined {
  return (
    PULL.exec(ref)?.[2] ??
    PULL_URL.exec(ref)?.[2] ??
    ISSUE_URL.exec(ref)?.[2] ??
    SHORT_FORGE.exec(ref)?.[1] ??
    BARE.exec(ref)?.[1]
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

/** Strict subset of Python `_snapshot_data`: returns `undefined` on any error or uncertain shape. */
function snapshotRefs(snapshotPath: string, journal?: ReadJournal): readonly string[] | undefined {
  let raw: string;
  try {
    if (journal !== undefined) {
      const read = journal.readFile(snapshotPath);
      if (read.kind === "absent") return [];
      if (read.kind !== "file") return undefined;
      raw = utf8.decode(read.bytes);
    } else {
      const info = lstatSync(snapshotPath, { throwIfNoEntry: false });
      if (info === undefined) return [];
      if (!info.isFile()) return undefined;
      raw = utf8.decode(readRegularFile(snapshotPath));
    }
  } catch {
    return undefined;
  }
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof data !== "object" || data === null || Array.isArray(data)) return undefined;
  const record = data as Record<string, unknown>;
  if (
    typeof record.repo !== "string" ||
    record.repo === "" ||
    record.repo === "unknown" ||
    !PRINTABLE.test(record.repo) ||
    SUSPICIOUS_REPO.test(record.repo)
  )
    return undefined;
  if (!Array.isArray(record.threads)) return undefined;
  if ("signals" in record && (!Array.isArray(record.signals) || record.signals.length !== 0))
    return undefined;
  const ids = new Set<string>();
  const refs: string[] = [];
  for (const item of record.threads) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) return undefined;
    const t = item as Record<string, unknown>;
    if (
      typeof t.id !== "string" ||
      typeof t.ref !== "string" ||
      typeof t.state !== "string" ||
      typeof t.role !== "string" ||
      !PRINTABLE.test(t.id) ||
      !PRINTABLE.test(t.ref) ||
      t.id.trim() === "" ||
      t.ref.trim() === "" ||
      !SNAPSHOT_STATES.has(t.state) ||
      !SNAPSHOT_ROLES.has(t.role)
    )
      return undefined;
    if ("work_type" in t && (typeof t.work_type !== "string" || !WORK_TYPE.test(t.work_type)))
      return undefined;
    if (
      "wait_kind" in t &&
      (typeof t.wait_kind !== "string" || !SNAPSHOT_WAIT_KINDS.has(t.wait_kind))
    )
      return undefined;
    if ("notifies" in t && typeof t.notifies !== "boolean") return undefined;
    if ("pending_work" in t && typeof t.pending_work !== "boolean") return undefined;
    if (ids.has(t.id)) return undefined;
    ids.add(t.id);
    refs.push(t.ref);
  }
  if (
    "owner_thread" in record &&
    (typeof record.owner_thread !== "string" || !ids.has(record.owner_thread))
  )
    return undefined;
  return refs;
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
function clearOfRef(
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

/** Ref-only checks use Python's ref and row scope. Other callers may supply a number or label
 * derived from context beyond the ref, so their conservative check also searches for those. */
export function requireNoPause(
  folder: string,
  ref: string,
  number: string | undefined = PULL.exec(ref)?.[2],
  label?: string,
  checkedPlan?: string,
  journal?: ReadJournal,
  refOnly = false,
): void {
  const named = number === undefined ? undefined : spells(number);
  const spoken = label?.toLowerCase();
  const wanted = spoken !== undefined && GENERATED_ID.test(spoken) ? undefined : spoken;
  const simpleLabel = number === undefined && wanted !== undefined && SIMPLE_LABEL.test(wanted);
  const unnamed = (named ?? wanted) === undefined;
  const spelled = (text: string): boolean =>
    named?.test(text) ?? (wanted !== undefined && text.toLowerCase().includes(wanted));
  const effectiveRefOnly =
    refOnly ||
    ((number === undefined || number === refNumberOf(ref)) &&
      (label === undefined || label === ref));
  const check = ({ name, path, text }: ReturnType<typeof planTexts>[number]) => {
    if (!MARKER_LINE.test(text)) return;
    let keys: string[];
    try {
      keys = pauseView(text).keys;
    } catch {
      return deferNow("invalid pause record");
    }
    if (keys.length === 0) return;
    // The selected plan's Items table has already resolved these item-only pauses by stable ID.
    if (
      path === checkedPlan &&
      !existsSync(`${path.slice(0, -".md".length)}.threads.json`) &&
      keys.every((key) => key.startsWith("item ") && key !== "item " + ref)
    )
      return;
    const own = ref === name.slice(0, -".md".length);
    const held = effectiveRefOnly
      ? !clearOfRef(path, text, keys, ref, own, journal)
      : own ||
        (unnamed
          ? mayEqual(path, text, keys, ref)
          : mayHold(path, text, keys, number, localRef(ref, number, wanted), simpleLabel, spelled));
    if (held) deferNow("a plan may pause this ref");
  };
  const watch = journal && watchPlansDir(journal, folder);
  for (const plan of watch?.plans ?? planTexts(folder)) check(plan);
  watch?.checks.push((plan, previous) => {
    if (plan.path === checkedPlan) deferNow("plan changed");
    if (!previous) check(plan);
  });
}
