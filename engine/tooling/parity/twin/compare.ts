// #617 twin replay T1: what differs between the Python and the engine runs of one call, each over
// its own copy that started equal. Both must give the same exit code, stdout and stderr, and touch
// the same paths. A touched lock or SQLite catalog is compared by existence and mode, UTF-8 text
// (JSONL rows among it, a BOM kept) by its parts once normalized, and anything else by its hash. A
// difference names no value. Given Python's second run of the call, from the same start, and alike
// to its first run but for how its marks show (the same exit, paths and entries, and each text with
// the same literals and marks of the same units), a mark is excused where Python's two runs show it
// otherwise and all three runs hold a mark of that unit there; nothing else is, and a second run
// unlike the first excuses nothing. Python's second run is normalized with its own, later window,
// and the first runs with theirs.
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { Normalizer } from "./normalize.ts";
import type { Mark, Window } from "./normalize.ts";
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

/** One side's text of a stream or file, and that side's normalizer. */
interface Shown {
  readonly raw: string;
  readonly normalizer: Normalizer;
}

const isMark = (part: string | Mark | undefined): part is Mark => typeof part === "object";
const show = (part: string | Mark | undefined): string =>
  isMark(part) ? part.shown : (part ?? "");

/** The first line, counted from 1, where the engine's text differs from Python's once normalized:
 *  part by part, a literal to the byte, a mark by how it shows or, `loose`, by its unit alone; 0
 *  when there is none. A mark the engine shows otherwise is excused where `steady`, Python's second
 *  run, shows it otherwise too and all three hold a mark of one unit. Each side's normalizer reads
 *  its text even when the texts match, so the ids each side mints stay numbered in step across its
 *  streams and files. */
function firstLine(left: Shown, right: Shown, steady?: Shown, loose = false): number {
  const parts = ({ raw, normalizer }: Shown) => normalizer.parts(raw);
  const [one, two] = [parts(left), parts(right)];
  const three = steady === undefined ? one : parts(steady);
  let before = "";
  for (let at = 0; at < Math.max(one.length, two.length); at++) {
    const [mine, theirs, kept] = [one[at], two[at], three[at]];
    const units = [mine, theirs, kept].map((part) => (isMark(part) ? part.unit : undefined));
    const excused = units[0] !== undefined && units.every((unit) => unit === units[0]);
    const [ours, other] = [show(mine), show(theirs)];
    const alike = loose && units[0] !== undefined ? units[0] === units[1] : ours === other;
    if (!alike && !(excused && show(kept) !== ours)) {
      let same = 0;
      while (same < ours.length && ours[same] === other[same]) same++;
      return (before + ours.slice(0, same)).split("\n").length;
    }
    before += ours;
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

/** How the entries of one path both sides touched and kept differ; Python's second run's file at
 *  that path, as text, may excuse only a mark. */
function entryDifferences(
  path: string,
  left: Entry,
  right: Entry,
  sides: Sides,
  loose: boolean,
): Difference[] {
  if (left.kind !== right.kind) return [{ where: "tree", path, what: "kind" }];
  const found: Difference[] = [];
  if (left.mode !== right.mode) found.push({ where: "tree", path, what: "mode" });
  if (left.kind !== "file" || LOCK.test(path)) {
    if (left.digest !== right.digest && !LOCK.test(path))
      found.push({ where: "tree", path, what: "content" });
    return found;
  }
  const [python, pyText, engine, tsText, again, reText] = sides;
  const one = text(python.root, path);
  const two = text(engine.root, path);
  if (one === undefined || two === undefined) {
    if (left.digest !== right.digest) found.push({ where: "tree", path, what: "content" });
    return found;
  }
  const three = again && text(again.root, path);
  const kept = three === undefined ? undefined : { raw: three, normalizer: reText };
  const mine = { raw: one, normalizer: pyText };
  const line = firstLine(mine, { raw: two, normalizer: tsText }, kept, loose);
  if (line > 0) found.push({ where: "tree", path, what: "content", line });
  return found;
}

/** How the third of `sides` differs from the first, the fifth excusing a mark; `loose`, a mark
 *  matches any of its unit. */
function differences(sides: Sides, loose = false): Difference[] {
  const [python, pyText, engine, tsText, again, reText] = sides;
  const found: Difference[] = [];
  if (python.exit !== engine.exit) found.push({ where: "exit" });
  for (const where of ["stdout", "stderr"] as const) {
    const kept = again && { raw: again[where], normalizer: reText };
    const mine = { raw: python[where], normalizer: pyText };
    const line = firstLine(mine, { raw: engine[where], normalizer: tsText }, kept, loose);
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
      found.push(...entryDifferences(path, left, right, sides, loose));
  }
  return found;
}

/** The differences of one call; `window` is null when both sides ran with the same `--now`, and
 *  `ids` holds the UUIDs the call found, as `uuids` gives them from the copy and the arguments.
 *  With `again`, Python's second run, alike to its first but for how its marks show, a mark its
 *  two runs show otherwise is excused; its `againWindow` normalizes only that run. */
export function compareCall(
  python: Side,
  engine: Side,
  window: Window | null,
  ids: ReadonlySet<string>,
  again?: Side,
  againWindow: Window | null = window,
): Difference[] {
  const normalizer = (span = window) => new Normalizer(span, ids);
  // How Python's second run differs from its first other than in how a mark shows.
  const unlike = (run: Side) =>
    differences(
      [python, normalizer(), run, normalizer(againWindow), undefined, normalizer()],
      true,
    );
  const steady = again !== undefined && unlike(again).length === 0 ? again : undefined;
  return differences([python, normalizer(), engine, normalizer(), steady, normalizer(againWindow)]);
}
