// #617 twin replay T1: what differs between the Python and the engine runs of one call, each over
// its own copy that started equal. Both must give the same exit code, stdout and stderr, and touch
// the same paths. A touched lock or SQLite catalog is compared by existence and mode, UTF-8 text
// (JSONL rows among it, a BOM kept) by line after normalizing, and anything else by its hash. A
// difference names no value. Given Python's second run of the call, from the same start, only what
// Python's two runs agree on is compared: an exit, line, path or entry they leave otherwise is not.
// A line that is JSON in both of Python's runs is compared field by field, through objects and
// arrays, where they agree: it is parsed as written, then its keys, strings and numbers are
// normalized one by one. A key both of Python's runs hold, a kind of value both keep (a time the
// normalizer rewrites keeps its unit), and a line both hold must stay in the engine's. A file both
// of Python's runs leave as text, or both as other bytes, differs when the engine leaves it the
// other way. Python's second run is normalized with its own,
// later window, and the first runs with theirs.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";

import { Normalizer } from "./normalize.ts";
import type { Window } from "./normalize.ts";
import { touched } from "./tree.ts";
import type { Entry, Tree } from "./tree.ts";

/** One engine's run of the call: its copy's root, the trees before and after, and its output. */
export interface Side {
  readonly root: string;
  readonly before: Tree;
  readonly after: Tree;
  readonly stdout: string;
  readonly stderr: string;
  readonly exit: number;
}

export type Difference =
  | { readonly where: "exit" }
  | { readonly where: "stdout" | "stderr"; readonly line: number }
  | {
      readonly where: "tree";
      readonly path: string;
      readonly what: "touched" | "kind" | "mode" | "content";
      readonly line?: number;
    };

const LOCK = /\.(?:lock(?:\.sqlite)?|catalog\.sqlite)(?:-wal|-shm|-journal)?$/u;
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

const NOT_JSON = Symbol("not JSON");

/** The line as JSON, or `NOT_JSON`; a line one text lacks is not JSON. */
function parsed(line: string | undefined): unknown {
  try {
    return JSON.parse(line ?? "") as unknown;
  } catch {
    return NOT_JSON;
  }
}

/** A number the normalizer rewrites, by its unit (`s`, `ms` or `pid`) and as it shows it: each unit
 *  a kind of its own, apart from any string, number or other unit. */
class NumberMark {
  readonly unit: string;
  readonly shown: string;
  constructor(unit: string, shown: string) {
    this.unit = unit;
    this.shown = shown;
  }
}

/** A time the normalizer rewrites whole, in seconds or milliseconds, with its precision. */
const TIME_MARK = /^<now:(s|ms)\d+>$/u;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" &&
  value !== null &&
  !Array.isArray(value) &&
  !(value instanceof NumberMark);

/** A JSON value's kind: `null`, `array`, `rewritten` and its unit for a `NumberMark`, or what
 *  `typeof` gives; `symbol` for a line not JSON. */
const kindOf = (value: unknown): string => {
  if (value instanceof NumberMark) return `rewritten ${value.unit}`;
  return value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
};

/** Whether `theirs` differs from `ours` where `steady` agrees with `ours`: a field or item both
 *  hold alike, a key both hold, a kind of value both keep, or a key neither holds. Values of one
 *  kind the two differ on are left out, and so is a key one of them lacks. */
function differsWhereSteady(ours: unknown, theirs: unknown, steady: unknown): boolean {
  if (isDeepStrictEqual(ours, steady)) return !isDeepStrictEqual(ours, theirs);
  const kind = kindOf(ours);
  if (kind !== kindOf(steady)) return false;
  if (kindOf(theirs) !== kind) return true;
  if (isRecord(ours) && isRecord(theirs) && isRecord(steady)) {
    const keys = new Set([...Object.keys(ours), ...Object.keys(steady), ...Object.keys(theirs)]);
    return [...keys].some((key) => {
      const has = (side: Record<string, unknown>) => Object.hasOwn(side, key);
      const [mine, other, kept] = [has(ours), has(theirs), has(steady)];
      if (mine !== kept) return false;
      return !mine || !other || differsWhereSteady(ours[key], theirs[key], steady[key]);
    });
  }
  if (!Array.isArray(ours) || !Array.isArray(theirs) || !Array.isArray(steady)) return false;
  if (ours.length !== steady.length) return false;
  if (theirs.length !== ours.length) return true;
  return ours.some((item, at) => differsWhereSteady(item, theirs[at], steady[at]));
}

/** One side's text of a stream or file, and that side's normalizer. */
interface Shown {
  readonly raw: string;
  readonly normalizer: Normalizer;
}

/** A parsed JSON value as the normalizer would show it: keys and strings normalized as text, and a
 *  number it would rewrite whole (a time in the window, a JSON `pid` of digits) a `NumberMark`. A
 *  number it would rewrite only in part, such as a negative time, stays as written. */
function shownJson(value: unknown, normalizer: Normalizer, key = ""): unknown {
  if (typeof value === "string") return normalizer.text(value);
  if (typeof value === "number") {
    const written = String(value);
    if (key === "pid" && /^\d+$/u.test(written)) return new NumberMark("pid", "<pid>");
    const shown = normalizer.text(written);
    const unit = TIME_MARK.exec(shown)?.[1];
    return unit === undefined ? value : new NumberMark(unit, shown);
  }
  if (Array.isArray(value)) return value.map((item) => shownJson(item, normalizer));
  if (!isRecord(value)) return value;
  const entries = Object.entries(value);
  return Object.fromEntries(
    entries.map(([name, item]) => [normalizer.text(name), shownJson(item, normalizer, name)]),
  );
}

/** The first line, counted from 1, where the texts differ once normalized and `steady` agrees with
 *  `left`: on the line, on whether it is there at all, or, for a line JSON as written in both, on
 *  what differs; 0 when there is none.
 *  Each side's normalizer reads its text even when the texts match, so the ids each side mints stay
 *  numbered in step across its streams and files. */
function firstLine(left: Shown, right: Shown, steady = left): number {
  const shown = ({ raw, normalizer }: Shown) => normalizer.text(raw);
  const [ours, theirs] = [shown(left), shown(right)];
  const kept = steady === left ? ours : shown(steady);
  if (ours === theirs) return 0;
  const one = ours.split("\n");
  const two = theirs.split("\n");
  const three = kept.split("\n");
  const raw = [left, right, steady].map((side) => side.raw.split("\n"));
  const json = (at: number, index: number, side: Shown) => {
    const value = parsed(raw[at]?.[index]);
    return value === NOT_JSON ? value : shownJson(value, side.normalizer);
  };
  const has = (lines: readonly string[], index: number) => index < lines.length;
  for (let index = 0; index < Math.max(one.length, two.length); index++) {
    if (one[index] === two[index]) continue;
    if (one[index] === three[index]) return index + 1;
    const held = has(one, index);
    if (held === has(three, index) && held !== has(two, index)) return index + 1;
    const [mine, other, again] = [left, right, steady].map((side, at) => json(at, index, side));
    // A second run's line that is not JSON matches no field of the first's, so it masks the line.
    if (mine !== NOT_JSON && differsWhereSteady(mine, other, again)) return index + 1;
  }
  return 0;
}

/** The file as UTF-8 text, or undefined when its bytes are not UTF-8. */
function text(root: string, path: string): string | undefined {
  try {
    return decoder.decode(readFileSync(join(root, path)));
  } catch (error) {
    if (error instanceof TypeError) return undefined;
    throw error;
  }
}

type Sides = readonly [Side, Normalizer, Side, Normalizer, Side | undefined, Normalizer];

/** How the entries of one path both sides touched and kept differ, where `steady`, Python's second
 *  run's entry, agrees with Python's. */
function entryDifferences(
  path: string,
  [left, right, steady]: readonly [Entry, Entry, Entry],
  sides: Sides,
): Difference[] {
  if (left.kind !== right.kind)
    return steady.kind === left.kind ? [{ where: "tree", path, what: "kind" }] : [];
  const found: Difference[] = [];
  if (left.mode !== right.mode && steady.mode === left.mode)
    found.push({ where: "tree", path, what: "mode" });
  const differs = left.digest !== right.digest && steady.digest === left.digest;
  if (left.kind !== "file" || LOCK.test(path)) {
    if (differs && !LOCK.test(path)) found.push({ where: "tree", path, what: "content" });
    return found;
  }
  const [python, pyText, engine, tsText, again, reText] = sides;
  const [one, two] = [text(python.root, path), text(engine.root, path)];
  const three = again === undefined ? one : text(again.root, path);
  if (one === undefined || two === undefined || three === undefined) {
    const kind =
      (one === undefined) === (three === undefined) && (one === undefined) !== (two === undefined);
    if (differs || kind) found.push({ where: "tree", path, what: "content" });
    return found;
  }
  const ours = { raw: one, normalizer: pyText };
  const kept = again === undefined ? ours : { raw: three, normalizer: reText };
  const line = firstLine(ours, { raw: two, normalizer: tsText }, kept);
  if (line > 0) found.push({ where: "tree", path, what: "content", line });
  return found;
}

/** The paths the two sides touched or kept otherwise; a path Python's two runs (`steady` being the
 *  second) touch or keep otherwise is left out. */
function treeDifferences(sides: Sides, steady: Side): Difference[] {
  const [python, , engine] = sides;
  const ours = new Set(touched(python.before, python.after));
  const theirs = new Set(touched(engine.before, engine.after));
  const again = new Set(touched(steady.before, steady.after));
  const found: Difference[] = [];
  for (const path of [...new Set([...ours, ...theirs])].sort()) {
    const [left, right, kept] = [python, engine, steady].map((side) => side.after.get(path));
    if (ours.has(path) !== again.has(path) || (left === undefined) !== (kept === undefined))
      continue;
    if (!ours.has(path) || !theirs.has(path) || (left === undefined) !== (right === undefined))
      found.push({ where: "tree", path, what: "touched" });
    else if (left !== undefined && right !== undefined && kept !== undefined)
      found.push(...entryDifferences(path, [left, right, kept], sides));
  }
  return found;
}

/** The differences of one call; `window` is null when both sides ran with the same `--now`, and
 *  `ids` holds the UUIDs the call found, as `uuids` gives them from the copy and the arguments.
 *  With `again`, Python's second run, only what Python's two runs agree on is compared; its
 *  `againWindow` normalizes only that run. */
export function compareCall(
  python: Side,
  engine: Side,
  window: Window | null,
  ids: ReadonlySet<string>,
  again?: Side,
  againWindow: Window | null = window,
): Difference[] {
  const normalizer = (span = window) => new Normalizer(span, ids);
  const sides: Sides = [python, normalizer(), engine, normalizer(), again, normalizer(againWindow)];
  const steady = again ?? python;
  const found: Difference[] = [];
  if (python.exit !== engine.exit && python.exit === steady.exit) found.push({ where: "exit" });
  for (const where of ["stdout", "stderr"] as const) {
    const ours = { raw: python[where], normalizer: sides[1] };
    const kept = again === undefined ? ours : { raw: again[where], normalizer: sides[5] };
    const line = firstLine(ours, { raw: engine[where], normalizer: sides[3] }, kept);
    if (line > 0) found.push({ where, line });
  }
  return [...found, ...treeDifferences(sides, steady)];
}
