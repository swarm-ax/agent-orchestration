// #617 twin replay T1: what differs between the Python and the engine runs of one call, each over
// its own copy that started equal. Both must give the same exit code, stdout and stderr, and touch
// the same paths. A touched lock or SQLite catalog is compared by existence and mode, UTF-8 text
// (JSONL rows among it, a BOM kept) by its parts once normalized, and anything else by its hash. A
// difference names no value. Given Python's second run of the call, from the same start, and alike
// to its first run but for how its marks show (the same exit, paths and entries, and each text with
// the same literals and marks of the same units), a mark is excused where the engine shows it as
// that run does, the first run otherwise, and all three runs hold a mark of that unit there. A
// minted id is excused only when the engine's ids, across the call's streams and files, are the
// whole run of them that Python's second run showed. Nothing else is, and a second run unlike the
// first excuses nothing. Python's second run is normalized with its own, later window, and the
// first runs with theirs.
// On a chain, whose copies keep their own ids, the engine's side reads its ids as the ones they
// stand for, but for one the call was given, and an id only Python's copy holds as none. Only a
// call alike throughout, with no second run, pairs each id both sides made at the same place, and
// an id paired before keeps its pair.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";

import { Normalizer } from "./normalize.ts";
import type { Mark, Parts, Window } from "./normalize.ts";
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

/** One text of the call as each side's normalizer read it, Python's second run's last when there is
 *  one, and the difference a line of it makes. */
interface Read {
  readonly parts: readonly [Parts, Parts, Parts | undefined];
  readonly at: (line: number) => Difference;
}

/** A difference, or a text to compare once the ids each side minted are known. */
type Found = Difference | Read;

const isMark = (part: string | Mark | undefined): part is Mark => typeof part === "object";
const show = (part: string | Mark | undefined): string =>
  isMark(part) ? part.shown : (part ?? "");

/** The first line, counted from 1, where the engine's text differs from Python's once normalized:
 *  part by part, a literal to the byte, a mark by how it shows or, `loose`, by its unit alone; 0
 *  when there is none. A mark the engine shows otherwise is excused where Python's second run shows
 *  it as the engine does and all three hold a mark of one unit; a minted id only with `ids`. */
function firstLine([one, two, steady]: Read["parts"], loose: boolean, ids: boolean): number {
  const three = steady ?? one;
  let before = "";
  for (let at = 0; at < Math.max(one.length, two.length); at++) {
    const [mine, theirs, kept] = [one[at], two[at], three[at]];
    const units = [mine, theirs, kept].map((part) => (isMark(part) ? part.unit : undefined));
    const unit = units.every((each) => each === units[0]) ? units[0] : undefined;
    const [ours, other] = [show(mine), show(theirs)];
    const alike = loose && units[0] !== undefined ? units[0] === units[1] : ours === other;
    const excused = unit !== undefined && (unit !== "id" || ids) && show(kept) === other;
    if (!alike && !excused) {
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

/** How the entries of one path both sides touched and kept differ, a text read to compare later;
 *  Python's second run's file at that path, as text, may excuse only a mark. */
function entryDifferences(path: string, left: Entry, right: Entry, sides: Sides): Found[] {
  if (left.kind !== right.kind) return [{ where: "tree", path, what: "kind" }];
  const found: Found[] = [];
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
  const kept = three === undefined ? undefined : reText.parts(three);
  const at = (line: number): Difference => ({ where: "tree", path, what: "content", line });
  return [...found, { parts: [pyText.parts(one), tsText.parts(two), kept], at }];
}

/** How the third of `sides` differs from the first, the fifth excusing a mark; `loose`, a mark
 *  matches any of its unit. Each side's normalizer reads every text, even where the texts match, so
 *  the ids each side mints stay numbered in step across its streams and files. */
function differences(sides: Sides, loose = false): Difference[] {
  const [python, pyText, engine, tsText, again, reText] = sides;
  const found: Found[] = [];
  if (python.exit !== engine.exit) found.push({ where: "exit" });
  for (const where of ["stdout", "stderr"] as const) {
    const kept = again && reText.parts(again[where]);
    const parts = [pyText.parts(python[where]), tsText.parts(engine[where]), kept] as const;
    found.push({ parts, at: (line) => ({ where, line }) });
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
  const reads = found.filter((item) => "parts" in item);
  const id = (part: string | Mark) => (isMark(part) && part.unit === "id" ? [part.shown] : []);
  const minted = (side: 1 | 2) => reads.flatMap(({ parts }) => (parts[side] ?? []).flatMap(id));
  // The engine's minted ids are excused only as the whole run of them Python's second run showed.
  const ids = isDeepStrictEqual(minted(1), minted(2));
  return found.flatMap((item) => {
    if (!("parts" in item)) return [item];
    const line = firstLine(item.parts, loose, ids);
    return line > 0 ? [item.at(line)] : [];
  });
}

/** On a chain: the ids the engine's copy made, each with the one Python's copy holds in its place,
 *  and the ids the call was given. */
export interface Chain {
  readonly aliases: Map<string, string>;
  readonly given: ReadonlySet<string>;
}

/** The differences of one call; `window` is null when both sides ran with the same `--now`, and
 *  `ids` holds the UUIDs the call found, as `uuids` gives them from the copy and the arguments.
 *  With `again`, Python's second run, alike to its first but for how its marks show, a mark the
 *  engine shows as that run does is excused; its `againWindow` normalizes only that run. On a
 *  `chain`, the engine's ids read as the ones they stand for, and a call alike throughout adds its
 *  pairs. */
export function compareCall(
  python: Side,
  engine: Side,
  window: Window | null,
  ids: ReadonlySet<string>,
  again?: Side,
  againWindow: Window | null = window,
  chain?: Chain,
): Difference[] {
  const normalizer = (span = window) => new Normalizer(span, ids);
  // How Python's second run differs from its first other than in how a mark shows.
  const unlike = (run: Side) =>
    differences(
      [python, normalizer(), run, normalizer(againWindow), undefined, normalizer()],
      true,
    );
  const steady = again !== undefined && unlike(again).length === 0 ? again : undefined;
  // An id the call was given is one both sides must show as given.
  const read = chain && new Map([...chain.aliases].filter(([, id]) => !chain.given.has(id)));
  const [ours, theirs] = [normalizer(), new Normalizer(window, ids, read)];
  const found = differences([python, ours, engine, theirs, steady, normalizer(againWindow)]);
  if (chain === undefined || again !== undefined || found.length > 0) return found;
  // Alike throughout, each side's k-th new id first shows where the other's does.
  const marks = new Map([...ours.made].map(([id, mark]) => [mark, id]));
  for (const [id, mark] of theirs.made) {
    const stands = marks.get(mark);
    if (stands !== undefined && stands !== id && !chain.aliases.has(id))
      chain.aliases.set(id, stands);
  }
  return found;
}
