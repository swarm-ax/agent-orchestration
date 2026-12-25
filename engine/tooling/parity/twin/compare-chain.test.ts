// #617 twin replay T3a: the comparison of one call on a chain, whose copies keep their own ids.
// Given aliases, the engine's ids read as Python's, but for one the call was given, and an id only
// Python's copy holds reads as none. Only a call alike throughout, with no second run, pairs the
// ids both sides made, each where the other side made its own, and an id paired before keeps its
// pair. Minted ids are excused only as the whole run of them Python's second run showed.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { compareCall } from "./compare.ts";
import type { Chain, Side } from "./compare.ts";
import { snapshot } from "./tree.ts";

const U1 = "0f8fad5b-d9cb-469f-a165-70867728950e";
const U2 = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
const U3 = "16fd2706-8baf-433b-82eb-8c7fada847da";
const U4 = "3b241101-e2bb-4255-8caf-4136c566a962";
const U5 = "9a2f3c4d-1e5b-4a6c-9d7e-8f0a1b2c3d4e";
const U6 = "c56a4180-65aa-42ec-a945-5fd21dec0538";

interface Run {
  readonly row?: string;
  readonly stdout?: string;
}

/** Both sides from one starting tree, each run's ledger row added in its own copy, then compared
 *  with no window; with `again`, Python's second run on a third copy. */
function compare(python: Run, engine: Run, found: ReadonlySet<string>, again?: Run, chain?: Chain) {
  const top = mkdtempSync(join(tmpdir(), "ao-twin-chain-compare-"));
  try {
    const side = (name: string, run: Run): Side => {
      const root = mkdtempSync(join(top, `${name}-`));
      writeFileSync(join(root, "ledger.jsonl"), '{"n":1}\n');
      const before = snapshot(root);
      if (run.row !== undefined) writeFileSync(join(root, "ledger.jsonl"), `{"n":1}\n${run.row}\n`);
      return { root, before, after: snapshot(root), stdout: run.stdout ?? "", stderr: "", exit: 0 };
    };
    const steady = again === undefined ? undefined : side("re", again);
    return compareCall(side("py", python), side("ts", engine), null, found, steady, null, chain);
  } finally {
    rmSync(top, { recursive: true, force: true });
  }
}

const ROW = [{ where: "tree", path: "ledger.jsonl", what: "content", line: 2 }];
const STDOUT = [{ where: "stdout", line: 1 }];
const NONE = new Set<string>();
const keyed = (id: string): Run => ({ row: `{"key":"${id}"}` });
const printed = (text: string): Run => ({ stdout: `${text}\n` });
const chainOf = (pairs: [string, string][] = [], given: string[] = []): Chain => ({
  aliases: new Map(pairs),
  given: new Set(given),
});

void test("with aliases the engine's ids read as Python's, and the ids both made join them", () => {
  const chain = chainOf();
  assert.deepEqual(compare(keyed(U1), keyed(U2), NONE, undefined, chain), []);
  assert.deepEqual([...chain.aliases], [[U2, U1]], "the pair both sides made");
  const found = new Set([U1]);
  assert.deepEqual(compare(printed(U1), printed(U2), found, undefined, chain), []);
  assert.deepEqual(compare(printed(U1), printed(U3), found, undefined, chain), STDOUT);
  assert.deepEqual([...chain.aliases], [[U2, U1]], "a found id makes no pair");
  assert.deepEqual(compare(printed(U1), printed(U2), found), STDOUT);
  const before = chainOf([...chain.aliases]);
  assert.deepEqual(compare(printed(U1), printed(U2), NONE, undefined, before), []);
  assert.deepEqual(
    [...before.aliases],
    [[U2, U1]],
    "an id read as its alias pairs with nothing new",
  );
  const steady = keyed(U3);
  assert.deepEqual(compare(keyed(U1), keyed(U2), NONE, steady, chainOf([[U2, U1]])), []);
});

void test("a call that differs pairs no id, so none reads as Python's by it later", () => {
  // Python prints one new id twice, as its second run does; the engine prints a new id and Python's.
  const chain = chainOf();
  const [one, two] = [printed(`${U1} ${U1}`), printed(`${U2} ${U1}`)];
  assert.deepEqual(compare(one, two, NONE, undefined, chain), STDOUT);
  assert.deepEqual([...chain.aliases], [], "no pair from a call that differs");
  assert.deepEqual(compare(one, two, NONE, printed(`${U3} ${U3}`), chain), STDOUT, "nor again");
  // Where Python's second run excuses two new ids for Python's one, neither is known to stand
  // for it.
  const excused = compare(one, printed(`${U2} ${U3}`), NONE, printed(`${U4} ${U5}`), chain);
  assert.deepEqual(excused, []);
  assert.deepEqual([...chain.aliases], [], "no pair from a call Python's second run excuses");
  // Python writes its new id and prints none; the engine prints one new id and writes another.
  const python = { stdout: "none\n", ...keyed(U1) };
  const engine = { stdout: `${U2}\n`, ...keyed(U3) };
  assert.deepEqual(compare(python, engine, NONE, undefined, chain), [...STDOUT, ...ROW]);
  assert.deepEqual([...chain.aliases], [], "no pair from a call that differs");
  assert.deepEqual(compare(printed(U1), printed(U2), new Set([U1]), undefined, chain), STDOUT);
});

void test("an id only Python's copy holds is none of the engine's, unless the call was given it", () => {
  const found = new Set([U1]);
  const chain = chainOf([[U2, U1]]);
  assert.deepEqual(
    compare(printed(`${U1} ${U1}`), printed(`${U2} ${U1}`), found, undefined, chain),
    STDOUT,
  );
  const mixed = `${U2.slice(0, 8).toUpperCase()}${U2.slice(8)}`;
  const upper = U1.toUpperCase();
  assert.deepEqual(compare(printed(upper), printed(mixed), found, undefined, chain), STDOUT);
  // Given Python's id, the engine must show that id, not its own.
  const given = chainOf([[U2, U1]], [U1]);
  assert.deepEqual(compare(printed(U1), printed(U2), found, undefined, given), STDOUT);
  assert.deepEqual(compare(printed(U1), printed(U1), found, undefined, given), []);
  // Where its alias does not apply, an id of the engine's that matches a new one of Python's keeps
  // its pair.
  assert.deepEqual(compare(keyed(U4), keyed(U2), found, undefined, given), []);
  assert.deepEqual([...given.aliases], [[U2, U1]], "the pair it had");
});

void test("minted ids are excused only as the whole run, though each place holds one of Python's", () => {
  const first = printed(`${U1} ${U1} ${U2}`);
  const again = printed(`${U3} ${U4} ${U3}`);
  assert.deepEqual(compare(first, printed(`${U5} ${U6} ${U6}`), NONE, again), STDOUT);
  assert.deepEqual(compare(first, printed(`${U5} ${U6} ${U5}`), NONE, again), []);
});
