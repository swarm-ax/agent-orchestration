// #617 twin replay T3a: on a chain no copy is made the other's again, so an id either side showed
// or wrote in an earlier call, on any stream, in a file, in a name or as a link's target, is one a
// later call finds: it keeps its value on both sides, and only an id neither side showed before
// reads as made. Over random short chains, the comparison says equal just where both sides' ids,
// so read, line up, in a name or a link's target just where they are the same, and in a catalog
// always. There an id may sit next to `_`, a letter or a hex digit, and it is still found. Minted
// ids are excused only as the whole run of them Python's second run showed.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { isDeepStrictEqual } from "node:util";

import { compareCall, type Side } from "./compare.ts";
import { remember } from "./replay.ts";
import { snapshot, type Tree } from "./tree.ts";

/** A seeded generator of numbers in [0, 1), so a failing chain can be run again. */
function seeded(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d_2b_79_f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
}

type Random = () => number;
type Place = "stdout" | "stderr" | "file" | "name" | "link" | "catalog";
const PLACES: readonly Place[] = ["stdout", "stderr", "file", "name", "link", "catalog"];
// What joins the ids in a name, a link's target or a catalog, and stands before and after them in
// a catalog: as a SQLite row puts a value's type byte, `U` for 36 bytes of text, or another
// column's last byte, before it.
const GLUES = ["+", "_", "U", "a"] as const;
// Python shows a new id, one it showed before, or one it showed earlier in the call; the engine
// also its own from before, one constant id, the id the call was given, or Python's at that place.
const OURS = ["fresh", "old", "again"] as const;
const THEIRS = ["fresh", "own", "constant", "given", "again", "python"] as const;
type Theirs = (typeof THEIRS)[number];

const pick = <T>(random: Random, items: readonly T[]): T =>
  items[Math.floor(random() * items.length)] as T;

/** A version 4 UUID from `random`. */
function mint(random: Random): string {
  const hex = (n: number) =>
    Array.from({ length: n }, () => Math.floor(random() * 16).toString(16)).join("");
  return `${hex(8)}-${hex(4)}-4${hex(3)}-a${hex(3)}-${hex(12)}`;
}

/** The ids Python shows in one call, none to two, each of a kind of `OURS`. */
function pythonIds(random: Random, ours: ReadonlySet<string>): string[] {
  const shown: string[] = [];
  for (let n = Math.floor(random() * 3); n > 0; n--) {
    const kind = pick(random, OURS);
    if (kind === "old" && ours.size > 0) shown.push(pick(random, [...ours]));
    else if (kind === "again" && shown.length > 0) shown.push(pick(random, shown));
    else shown.push(mint(random));
  }
  return shown;
}

/** The ids the engine shows in one call, mostly as many as Python's, each of a kind of `THEIRS`
 *  drawn from `old`, Python's at that place, or its own earlier in the call; a new one without. */
function engineIds(
  random: Random,
  python: readonly string[],
  old: Readonly<Partial<Record<Theirs, readonly string[]>>>,
): string[] {
  const shown: string[] = [];
  const count = random() < 0.8 ? python.length : Math.floor(random() * 3);
  for (let at = 0; at < count; at++) {
    // One in four places the engine shows Python's, so that ids alike are common.
    const kind = random() < 0.25 ? "python" : pick(random, THEIRS);
    const from = { ...old, again: shown, python: python.slice(at, at + 1) }[kind] ?? [];
    shown.push(from.length > 0 ? pick(random, from) : mint(random));
  }
  return shown;
}

/** One side's run of call `call` that shows `shown` on one stream, in a new file, in a new file's
 *  name, as a new link's target, or in a new catalog, the last three joined by `glue`. */
function sideOf(
  root: string,
  before: Tree,
  shown: readonly string[],
  place: Place,
  call: number,
  glue: string,
) {
  const line = `${shown.join(" ")}\n`;
  const glued = shown.join(glue);
  if (place === "file") writeFileSync(join(root, `call-${call}.txt`), line);
  if (place === "name") writeFileSync(join(root, `call-${call}_${glued}`), "");
  if (place === "link") symlinkSync(`to_${glued}`, join(root, `call-${call}.lnk`));
  if (place === "catalog")
    writeFileSync(join(root, `call-${call}.catalog.sqlite`), glue + glued + glue);
  const [stdout, stderr] = [place === "stdout" ? line : "", place === "stderr" ? line : ""];
  return { root, before, after: snapshot(root, before), stdout, stderr, exit: 0 };
}

/** How `shown` reads: an id seen before the call as itself, any other by the order it first shows
 *  in. The reference the comparison must follow. */
function shape(shown: readonly string[], seen: ReadonlySet<string>): (string | number)[] {
  const made: string[] = [];
  return shown.map((id) => {
    if (seen.has(id)) return id;
    if (!made.includes(id)) made.push(id);
    return made.indexOf(id);
  });
}

/** What a call tests: sides apart, alike with Python's id found or made, and, apart or not, the
 *  engine showing an id seen before where Python shows as many new ones. A path is compared as
 *  written, so in a name or a link's target the ids are alike only when they are the same. */
function kinds(
  python: readonly string[],
  engine: readonly string[],
  seen: ReadonlySet<string>,
  place: Place,
) {
  const fresh = python.every((id) => !seen.has(id));
  const named = place === "name" || place === "link";
  const read = () => isDeepStrictEqual(shape(python, seen), shape(engine, seen));
  // A catalog compares by existence and mode only.
  const alike = place === "catalog" || (named ? isDeepStrictEqual(python, engine) : read());
  const stale = fresh && python.length === engine.length && engine.some((id) => seen.has(id));
  const main = !alike ? "apart" : !fresh ? "found" : python.length > 0 ? "made" : undefined;
  return { alike, told: [main, stale ? "stale" : undefined] };
}

void test("over random chains, the comparison says equal just where both sides' ids line up", () => {
  const random = seeded(617);
  const top = mkdtempSync(join(tmpdir(), "ao-twin-chain-ids-"));
  const failed: string[] = [];
  const told = new Map<string | undefined, number>();
  try {
    for (let chain = 0; chain < 400; chain++) {
      const sets = () => new Set<string>();
      const [ids, seen, ours, theirs] = [sets(), sets(), sets(), sets()];
      const constant = [mint(random)];
      const roots = ["py", "ts"].map((name) => join(top, String(chain), name));
      for (const root of roots) mkdirSync(root, { recursive: true });
      let trees = roots.map((root) => snapshot(root));
      const calls = 2 + Math.floor(random() * 3);
      for (let call = 0; call < calls; call++) {
        const given = ours.size > 0 && random() < 0.5 ? [pick(random, [...ours])] : [];
        // The call's arguments are found ids, as the replay adds them before either side runs.
        for (const id of given) for (const set of [ids, seen]) set.add(id);
        const python = pythonIds(random, ours);
        const engine = engineIds(random, python, { own: [...theirs], constant, given });
        const [place, glue] = [pick(random, PLACES), pick(random, GLUES)];
        const [py, ts] = [python, engine].map((shown, side) =>
          sideOf(roots[side] ?? top, trees[side] ?? new Map(), shown, place, call, glue),
        ) as [Side, Side];
        const equal = compareCall(py, ts, null, ids).length === 0;
        const { alike, told: each } = kinds(python, engine, seen, place);
        if (equal !== alike)
          failed.push(`chain ${chain} call ${call} on ${place} by ${glue}: ${equal}`);
        for (const kind of each) told.set(kind, (told.get(kind) ?? 0) + 1);
        remember(ids, [py, ts]);
        for (const id of python) for (const set of [ours, seen]) set.add(id);
        for (const id of engine) for (const set of [theirs, seen]) set.add(id);
        trees = [py.after, ts.after];
      }
    }
  } finally {
    rmSync(top, { recursive: true, force: true });
  }
  assert.deepEqual(failed.slice(0, 5), [], `${failed.length} calls read otherwise`);
  for (const kind of ["apart", "stale", "made", "found"])
    assert.ok((told.get(kind) ?? 0) >= 40, `${kind}: ${JSON.stringify([...told])}`);
});

void test("minted ids are excused only as the whole run, though each place holds one of Python's", () => {
  const top = mkdtempSync(join(tmpdir(), "ao-twin-chain-ids-"));
  try {
    const side = (name: string, stdout: string): Side => {
      const root = join(top, name);
      mkdirSync(root);
      const tree = snapshot(root);
      return { root, before: tree, after: tree, stdout: `${stdout}\n`, stderr: "", exit: 0 };
    };
    const id = (n: number) => `${String(n).repeat(8)}-d9cb-469f-a165-70867728950e`;
    const python = side("py", `${id(1)} ${id(1)} ${id(2)}`);
    const again = side("re", `${id(3)} ${id(4)} ${id(3)}`);
    const none = new Set<string>();
    const differs = compareCall(
      python,
      side("ts", `${id(5)} ${id(6)} ${id(6)}`),
      null,
      none,
      again,
    );
    assert.deepEqual(differs, [{ where: "stdout", line: 1 }]);
    const alike = side("ts2", `${id(5)} ${id(6)} ${id(5)}`);
    assert.deepEqual(compareCall(python, alike, null, none, again), []);
  } finally {
    rmSync(top, { recursive: true, force: true });
  }
});
