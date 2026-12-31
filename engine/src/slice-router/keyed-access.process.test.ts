import assert from "node:assert/strict";
import { chmodSync, mkdirSync, readdirSync, rmSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { afterEach, test } from "node:test";

import {
  adapted,
  approve,
  bound,
  call,
  checked,
  fresh,
  fx,
  keyed,
  operations,
  pass,
  pick,
  receipts,
  state,
  store,
  written,
} from "./keyed-gates-fixture.test.ts";

// A receipts directory this user cannot write (#617): Python names it before the command runs, and
// the engine gives the same answer itself, with nothing run, written or handed over.
const REFUSED = {
  status: 1,
  stdout:
    "action: restore access to the idempotency receipts directory and check the mutation state before retrying\n",
  stderr: "",
};
const COMMANDS: Record<string, readonly string[]> = {
  scope: ["scope", "--base", fx.base],
  select: pick,
  "dispatch-check": bound,
  "review-round": pass,
  "land-check": checked,
  "land-check --adapter": [...adapted, "--write-receipt", join(state, "pr.json")],
  log: "log --event friction --category other --severity P3 --note slow --ref beds".split(" "),
};
const locked: string[] = [];
const close = (path: string, mode = 0o500) => {
  chmodSync(path, mode);
  locked.push(path);
};
const open = () => {
  for (const path of locked.splice(0)) chmodSync(path, 0o700);
};
afterEach(open);
const tree = () => (readdirSync(state, { recursive: true }) as string[]).sort();

for (const [name, args] of Object.entries(COMMANDS)) {
  void test(`${name}: a read-only receipts directory`, () => {
    for (const python of [true, false]) {
      approve();
      mkdirSync(store);
      close(store);
      const [prior, rows] = [tree(), written()];
      assert.deepEqual(call(python, keyed(args)), REFUSED);
      assert.deepEqual([tree(), written(), operations()], [prior, rows, []]);
      open();
      fresh();
    }
  });
}

void test("a receipts directory that cannot be created or entered", () => {
  close(state);
  for (const python of [true, false])
    assert.deepEqual(call(python, keyed(COMMANDS["scope"] ?? [])), REFUSED);
  open();
  mkdirSync(store);
  close(store, 0o000);
  for (const python of [true, false])
    assert.deepEqual(call(python, keyed(COMMANDS["scope"] ?? [])), REFUSED);
});

void test("a read-only directory answers a stored key until its next sweep", () => {
  const args = keyed(COMMANDS["scope"] ?? []);
  const first = call(false, args);
  assert.equal(first.status, 0, first.stdout + first.stderr);
  close(store);
  for (const python of [true, false]) assert.deepEqual(call(python, args), first);
  // Another key shares no lock file, so its lock cannot be created.
  for (const python of [true, false])
    assert.deepEqual(call(python, [...args.slice(0, -1), "other"]), REFUSED);
  utimesSync(join(store, ".sweep"), 1, 1);
  for (const python of [true, false]) assert.deepEqual(call(python, args), REFUSED);
  open();
  assert.equal(receipts().length, 1);
  rmSync(store, { recursive: true });
});
