// `work_hold(ref=...)` in orch_pause.py, for the one answer it needs: no plan holds this ref. Python
// holds a pull request only through a canonical `owner/repo#N` or `#N` record with its number, or through a
// row, which is one line, that spells it and is the record's: every doubt about that defers.
import { join } from "node:path";

import { planFile, plansEntries } from "../commands/board/sandbox.ts";
import { scanPlan } from "../commands/plans/plan-file.ts";
import { itemsLayout, unescape } from "../commands/plans/table.ts";
import { pythonRegex } from "../parity/regex.ts";
import { labels, pauseView, refKey } from "../plan-catalog/pauses.ts";
import { existsSync, readRegularFile, realpathSync, statSync } from "../regular-file.ts";
import { watchPlansDir, type ReadJournal } from "./host-watch.ts";
import { deferNow } from "./result.ts";
import { PULL } from "./verdict-subject.ts";

const MARKER = "<!-- orch:paused ";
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
// `_ref_key` leaves such a ref as it is and `_same_ref` matches it by equality only.
const PLAIN_REF = pythonRegex(String.raw`^[A-Za-z0-9][A-Za-z0-9._-]*\Z`);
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

/** `#N` keys of one number that Python could read in one repository: the same one, or either is bare. */
function sameNumber(left: string, right: string): boolean {
  const [repo, number] = left.split("#");
  const [other, wanted] = right.split("#");
  return (
    number !== undefined && number === wanted && (repo === other || repo === "" || other === "")
  );
}

/** Python `pause_scope` for a ref-only `work_hold` on a `PLAIN_REF`: true only when it certainly
 * returns no record. A whole-plan pause, a sidecar and a table without IDs stay in doubt. */
function clearOfRef(path: string, text: string, keys: readonly string[], ref: string): boolean {
  if (!PLAIN_REF.test(ref) || keys.includes("plan")) return false;
  if (!keys.every((key) => PRINTABLE.test(key))) return false;
  if (existsSync(`${path.slice(0, -".md".length)}.threads.json`)) return false;
  try {
    const plan = scanPlan(realpathSync.native(path));
    if (utf8.decode(plan.base.bytes) !== text) return false;
    const layout = itemsLayout(plan);
    if (layout?.columns.has("id") !== true) return false;
    // The header picks the columns by word boundaries, which the two Unicode versions may not share.
    if (!layout.head.every((cell) => PRINTABLE.test(cell))) return false;
    const found = new Set([ref]);
    for (const row of layout.rows) {
      // A label equal to the ref is spelled in the row's line.
      if (!(plan.lines[row.line] ?? "").includes(ref)) continue;
      const cell = unescape(row.cells[layout.columns.get("ref") ?? -1] ?? "");
      if (!PRINTABLE.test(row.id) || !PRINTABLE.test(cell)) return false;
      const own = labels(row.id, cell, undefined);
      if (!own.has(ref)) continue;
      if (keys.includes(`item ${row.id}`)) return false;
      for (const label of Array.from(own)) found.add(label);
    }
    return keys.every((key) => {
      if (!key.startsWith("ref ")) return true;
      const paused = refKey(key.slice(4), undefined);
      return Array.from(found).every((label) => label !== paused && !sameNumber(label, paused));
    });
  } catch {
    return false;
  }
}

/** `number` is the item's, when the ref is not a pull request's but still names one. A ref that
 * names none is looked for as a `label`; with neither, `mayEqual` decides. `refOnly` is Python's
 * `work_hold(ref=...)` with no thread, where `clearOfRef` can overrule both. */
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
  const check = ({ name, path, text }: ReturnType<typeof planTexts>[number]) => {
    if (!text.includes(MARKER)) return;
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
    // A whole-plan pause also holds a ref that is the plan's own name, whatever its text says.
    const own = ref === name.slice(0, -".md".length);
    const held = unnamed
      ? mayEqual(path, text, keys, ref)
      : mayHold(path, text, keys, number, localRef(ref, number, wanted), simpleLabel, spelled);
    const exact = refOnly && number === undefined;
    if (own || (held && !(exact && clearOfRef(path, text, keys, ref))))
      deferNow("a plan may pause this ref");
  };
  const watch = journal && watchPlansDir(journal, folder);
  for (const plan of watch?.plans ?? planTexts(folder)) check(plan);
  watch?.checks.push((plan, previous) => {
    if (plan.path === checkedPlan) deferNow("plan changed");
    if (!previous) check(plan);
  });
}
