// #617 twin replay T3a: the comparison of one call whose ids are random keys in their 32-digit
// form, as a ledger row's `claim` holds, or on a chain, whose copies keep their own ids. Such a key
// is a UUID: one the call made is excused only as the whole run of them Python's second run showed,
// and a 32-digit digest is none. Given aliases, the engine's ids read as Python's, and the ids both
// sides made join them by their order.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { compareCall } from "./compare.ts";
import type { Side } from "./compare.ts";
import { snapshot } from "./tree.ts";

const U1 = "0f8fad5b-d9cb-469f-a165-70867728950e";
const U2 = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
const U3 = "16fd2706-8baf-433b-82eb-8c7fada847da";
const U4 = "3b241101-e2bb-4255-8caf-4136c566a962";
const U5 = "9a2f3c4d-1e5b-4a6c-9d7e-8f0a1b2c3d4e";

interface Run {
  readonly row?: string;
  readonly stdout?: string;
}

/** Both sides from one starting tree, each run's ledger row added in its own copy, then compared
 *  with no window; with `again`, Python's second run on a third copy. */
function compare(
  python: Run,
  engine: Run,
  found: ReadonlySet<string>,
  again?: Run,
  aliases?: Map<string, string>,
) {
  const top = mkdtempSync(join(tmpdir(), "ao-twin-keys-"));
  try {
    const side = (name: string, run: Run): Side => {
      const root = mkdtempSync(join(top, `${name}-`));
      writeFileSync(join(root, "ledger.jsonl"), '{"n":1}\n');
      const before = snapshot(root);
      if (run.row !== undefined) writeFileSync(join(root, "ledger.jsonl"), `{"n":1}\n${run.row}\n`);
      return { root, before, after: snapshot(root), stdout: run.stdout ?? "", stderr: "", exit: 0 };
    };
    const steady = again === undefined ? undefined : side("re", again);
    return compareCall(side("py", python), side("ts", engine), null, found, steady, null, aliases);
  } finally {
    rmSync(top, { recursive: true, force: true });
  }
}

const ROW = [{ where: "tree", path: "ledger.jsonl", what: "content", line: 2 }];
const keyed = (id: string): Run => ({ row: `{"key":"${id}"}` });

void test("a claim in its 32-digit form is excused only as the whole run Python's second run showed", () => {
  const key = (id: string) => id.replaceAll("-", "");
  const [K1, K2, K3, K4, K5] = [key(U1), key(U2), key(U3), key(U4), key(U5)];
  const none = new Set<string>();
  // A retro start, as `log` writes it: the row holds the claim, and stdout names the one to finish
  // with; here `printed` and `kept` may differ.
  const start = (printed: string, kept = printed): Run => ({
    stdout: `action: run retro for a/b; finish with --claim ${printed}\n`,
    row: `{"event":"retro","phase":"start","claim":"${kept}"}`,
  });
  assert.deepEqual(compare(start(K1), start(K2), none, start(K3)), [], "each run its own claim");
  assert.deepEqual(compare(start(K1), start(K2, K3), none, start(K4)), ROW, "a claim not written");
  const kept = compare(start(K1), start(K2, K3), none, start(K4, K5));
  assert.deepEqual(kept, [], "as Python's second run printed one claim and wrote another");
  assert.deepEqual(compare(start(K1), start(K2), new Set([K1])), [
    { where: "stdout", line: 1 },
    ...ROW,
  ]);
  // Two 32-digit digests, neither a version 4 UUID.
  const [D1, D2] = ["9e107d9d372bb6826bd81d3542a419d6", "d41d8cd98f00b204e9800998ecf8427e"];
  const digest = (value: string): Run => ({ stdout: `${value}\n` });
  const shown = compare(digest(D1), digest(D2), none, digest(D2));
  assert.deepEqual(shown, [{ where: "stdout", line: 1 }], "a digest, even as Python's second run");
});

void test("with aliases the engine's ids read as Python's, and the ids both made join them", () => {
  const aliases = new Map<string, string>();
  const none = new Set<string>();
  assert.deepEqual(compare(keyed(U1), keyed(U2), none, undefined, aliases), []);
  assert.deepEqual([...aliases], [[U2, U1]], "the pair both sides made");
  const printed = (id: string) => ({ stdout: `${id}\n` });
  const found = new Set([U1]);
  assert.deepEqual(compare(printed(U1), printed(U2), found, undefined, aliases), []);
  assert.deepEqual(compare(printed(U1), printed(U3), found, undefined, aliases), [
    { where: "stdout", line: 1 },
  ]);
  assert.deepEqual([...aliases], [[U2, U1]], "a found id makes no pair");
  assert.deepEqual(compare(printed(U1), printed(U2), found), [{ where: "stdout", line: 1 }]);
  const before = new Map(aliases);
  assert.deepEqual(compare(printed(U1), printed(U2), none, undefined, before), []);
  assert.deepEqual([...before], [[U2, U1]], "an id read as its alias pairs with nothing new");
  const steady = keyed(U3);
  assert.deepEqual(compare(keyed(U1), keyed(U2), none, steady, new Map([[U2, U1]])), []);
});
