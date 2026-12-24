// #617 twin replay T1: what differs between the Python and the engine runs of one call, each over
// its own copy that started equal. Both must give the same exit code, stdout and stderr, and touch
// the same paths. A touched lock or SQLite catalog is compared by existence and mode, UTF-8 text
// (JSONL rows among it, a BOM kept) by line after normalizing, and anything else by its hash. A
// difference names no value. Given Python's second run of the call, from the same start, only what
// Python's two runs agree on is compared: an exit, line, path or entry they leave otherwise is not.
import { readFileSync } from "node:fs";
import { join } from "node:path";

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

/** The first line, counted from 1, where the texts differ and `steady` agrees with `left`; 0 when
 *  there is none. */
function firstLine(left: string, right: string, steady = left): number {
  if (left === right) return 0;
  const one = left.split("\n");
  const two = right.split("\n");
  const three = steady.split("\n");
  for (let index = 0; index < Math.max(one.length, two.length); index++)
    if (one[index] !== two[index] && one[index] === three[index]) return index + 1;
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
    if (differs) found.push({ where: "tree", path, what: "content" });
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
 *  With `again`, Python's second run, only what Python's two runs agree on is compared. */
export function compareCall(
  python: Side,
  engine: Side,
  window: Window | null,
  ids: ReadonlySet<string>,
  again?: Side,
): Difference[] {
  const normalizer = () => new Normalizer(window, ids);
  const sides: Sides = [python, normalizer(), engine, normalizer(), again, normalizer()];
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
