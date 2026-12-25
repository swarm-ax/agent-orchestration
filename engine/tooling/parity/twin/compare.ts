// #617 twin replay T1: what differs between the Python and the engine runs of one call, each over
// its own copy that started equal. Both must give the same exit code, stdout and stderr, and touch
// the same paths. A touched lock or SQLite catalog is compared by existence and mode, UTF-8 text
// (JSONL rows among it, a BOM kept) by line after normalizing, and anything else by its hash. A
// difference names no value. Given Python's second run of the call, from the same start, only what
// Python's two runs agree on is compared: an exit, line, path or entry they leave otherwise is not.
// A line that is JSON in both of Python's runs is compared field by field, through objects and
// arrays, where they agree. A file both of Python's runs leave as text, or both as other bytes,
// differs when the engine leaves it the other way. Python's second run is normalized with its own,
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

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Whether `theirs` differs from `ours` where `steady` agrees with `ours`: a field or item both
 *  hold alike, or one neither holds. Values the two differ on are left out. */
function differsWhereSteady(ours: unknown, theirs: unknown, steady: unknown): boolean {
  if (isDeepStrictEqual(ours, steady)) return !isDeepStrictEqual(ours, theirs);
  if (isRecord(ours) && isRecord(steady)) {
    if (!isRecord(theirs)) return true;
    const keys = new Set([...Object.keys(ours), ...Object.keys(steady), ...Object.keys(theirs)]);
    return [...keys].some((key) =>
      key in ours !== key in steady
        ? false
        : key in ours
          ? differsWhereSteady(ours[key], theirs[key], steady[key])
          : true,
    );
  }
  if (!Array.isArray(ours) || !Array.isArray(steady) || ours.length !== steady.length) return false;
  if (!Array.isArray(theirs) || theirs.length !== ours.length) return true;
  return ours.some((item, at) => differsWhereSteady(item, theirs[at], steady[at]));
}

/** The first line, counted from 1, where the texts differ and `steady` agrees with `left`, or, for
 *  a line JSON in both, agrees on what differs; 0 when there is none. */
function firstLine(left: string, right: string, steady = left): number {
  if (left === right) return 0;
  const one = left.split("\n");
  const two = right.split("\n");
  const three = steady.split("\n");
  for (let index = 0; index < Math.max(one.length, two.length); index++) {
    if (one[index] === two[index]) continue;
    if (one[index] === three[index]) return index + 1;
    const [ours, theirs, kept] = [one[index], two[index], three[index]].map(parsed);
    // A second run's line that is not JSON matches no field of the first's, so it masks the line.
    if (ours !== NOT_JSON && differsWhereSteady(ours, theirs, kept)) return index + 1;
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
  const shown = pyText.text(one);
  const line = firstLine(shown, tsText.text(two), again === undefined ? shown : reText.text(three));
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
    const shown = sides[1].text(python[where]);
    const other = again === undefined ? shown : sides[5].text(again[where]);
    const line = firstLine(shown, sides[3].text(engine[where]), other);
    if (line > 0) found.push({ where, line });
  }
  return [...found, ...treeDifferences(sides, steady)];
}
