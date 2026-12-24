// #617 twin replay T1: what differs between the Python and the engine runs of one call, each over
// its own copy that started equal. Both must give the same exit code, stdout and stderr, and touch
// the same paths. A touched lock or SQLite catalog is compared by existence and mode, UTF-8 text
// (JSONL rows among it, a BOM kept) by line after normalizing, and anything else by its hash. A
// difference names no value.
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

/** The first line, counted from 1, where the texts differ; 0 when they are equal. */
function firstLine(left: string, right: string): number {
  if (left === right) return 0;
  const one = left.split("\n");
  const two = right.split("\n");
  let index = 0;
  while (one[index] === two[index]) index++;
  return index + 1;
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

type Sides = readonly [Side, Normalizer, Side, Normalizer];

/** How the entries of one path both sides touched and kept differ. */
function entryDifferences(path: string, left: Entry, right: Entry, sides: Sides): Difference[] {
  if (left.kind !== right.kind) return [{ where: "tree", path, what: "kind" }];
  const found: Difference[] = [];
  if (left.mode !== right.mode) found.push({ where: "tree", path, what: "mode" });
  if (left.kind !== "file" || LOCK.test(path)) {
    if (left.digest !== right.digest && !LOCK.test(path))
      found.push({ where: "tree", path, what: "content" });
    return found;
  }
  const [python, pyText, engine, tsText] = sides;
  const one = text(python.root, path);
  const two = text(engine.root, path);
  if (one === undefined || two === undefined) {
    if (left.digest !== right.digest) found.push({ where: "tree", path, what: "content" });
    return found;
  }
  const line = firstLine(pyText.text(one), tsText.text(two));
  if (line > 0) found.push({ where: "tree", path, what: "content", line });
  return found;
}

/** The differences of one call; `window` is null when both sides ran with the same `--now`, and
 *  `ids` holds the UUIDs the call found, as `uuids` gives them from the copy and the arguments. */
export function compareCall(
  python: Side,
  engine: Side,
  window: Window | null,
  ids: ReadonlySet<string>,
): Difference[] {
  const sides: Sides = [python, new Normalizer(window, ids), engine, new Normalizer(window, ids)];
  const found: Difference[] = [];
  if (python.exit !== engine.exit) found.push({ where: "exit" });
  for (const where of ["stdout", "stderr"] as const) {
    const line = firstLine(sides[1].text(python[where]), sides[3].text(engine[where]));
    if (line > 0) found.push({ where, line });
  }
  const ours = new Set(touched(python.before, python.after));
  const theirs = new Set(touched(engine.before, engine.after));
  for (const path of [...new Set([...ours, ...theirs])].sort()) {
    const left = python.after.get(path);
    const right = engine.after.get(path);
    if (!ours.has(path) || !theirs.has(path) || (left === undefined) !== (right === undefined))
      found.push({ where: "tree", path, what: "touched" });
    else if (left !== undefined && right !== undefined)
      found.push(...entryDifferences(path, left, right, sides));
  }
  return found;
}
