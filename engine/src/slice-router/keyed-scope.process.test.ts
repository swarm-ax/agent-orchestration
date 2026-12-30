import assert from "node:assert/strict";
import { rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import {
  add,
  both,
  call,
  DEFERRED,
  fresh,
  fx,
  keyed,
  ledger,
  receipt,
  receipts,
  rows,
  state,
  store,
  written,
} from "./keyed-gates-fixture.test.ts";

// `scope --idempotency-key` on Node and on Python (#617): one receipt, and one result per key.
const plain = ["scope", "--base", fx.base];
const recorded = [
  ...["scope", "--base", fx.base, "--head", fx.head, "--ref", "beds"],
  ...["--author", "codex:gpt-6-2-sol@low", "--author-role", "implementer"],
];
const task = "scope --task implementation --role implementer --risk low --base".split(" ");
const CASES: Record<string, { args: readonly string[]; status: number; rows: number }> = {
  "a diff": { args: plain, status: 0, rows: 0 },
  "a diff of a named checkout": {
    args: [...plain, "--head", fx.head, "--repo-dir", fx.repo, "--full"],
    status: 0,
    rows: 0,
  },
  "limits and expected paths": {
    args: [...plain, "--max-files", "9", "--expect", "*.md", "src/*"],
    status: 0,
    rows: 0,
  },
  "an implementation receipt": { args: recorded, status: 0, rows: 1 },
  "a base that does not exist": { args: ["scope", "--base", "absent"], status: 1, rows: 0 },
  "a task": { args: [...task, fx.base], status: 0, rows: 0 },
};
for (const [label, { args, status, rows: count }] of Object.entries(CASES))
  void test(`${label}: both engines store one scope receipt and replay the other's`, () => {
    const seen = [true, false].map((python) => {
      fresh();
      const first = both(keyed(args), python, written);
      assert.equal(first.status, status, first.stdout + first.stderr);
      assert.equal(written(), count);
      const { files, ...rest } = receipt();
      const kept = files?.filter(({ path }) => !path.endsWith("-cache.json"));
      return [first, JSON.stringify({ ...rest, files: kept }), rows().map(({ event }) => event)];
    });
    assert.deepEqual(seen[1], seen[0]);
  });

const limited = [...plain, "--max-lines", "1000"];
for (const python of [true, false])
  void test(`${python ? "Python" : "Node"}'s scope receipt answers for its arguments only`, () => {
    const first = call(python, keyed(limited));
    assert.equal(first.status, 0, first.stdout + first.stderr);
    const changed = call(true, keyed([...limited, "--full"]));
    assert.equal(changed.status, 1);
    assert.ok(changed.stdout.startsWith("action: reuse the original command"), changed.stdout);
    assert.deepEqual(call(false, keyed([...limited, "--full"])), changed);
    // Python does not check a scope again: the first answer stands over a tree that changed.
    const late = join(fx.repo, "late.txt");
    writeFileSync(late, "late\n".repeat(5000));
    try {
      assert.notDeepEqual(call(false, limited), first);
      for (const engine of [true, false]) assert.deepEqual(call(engine, keyed(limited)), first);
    } finally {
      rmSync(late);
    }
  });

void test("a stored scope stands when a cap decision later names its reference", () => {
  const first = call(false, keyed(recorded));
  assert.equal(first.status, 0, first.stdout + first.stderr);
  add({ event: "review-cap", repo: "demo", ref: "beds", decision: "close-and-redesign" });
  for (const engine of [true, false]) assert.deepEqual(call(engine, keyed(recorded)), first);
  assert.equal(written(), 2);
});

void test("a keyed scope that must defer writes nothing", () => {
  const unsafe = ["scope", "--base", "a..b"];
  assert.deepEqual(call(false, keyed(unsafe)), DEFERRED);
  assert.deepEqual([receipts(), written()], [[], 0]);
  const held = call(false, keyed(unsafe), { AO_ALLOW_PYTHON: "0" });
  assert.equal(held.status, 1);
  assert.ok(held.stderr.startsWith("error: scope unsafe base needs Python"), held.stderr);
  // The key does not hide a store that Python would have to open.
  rmSync(store, { recursive: true, force: true });
  symlinkSync(join(state, "elsewhere"), store);
  assert.deepEqual(call(false, keyed(recorded)), DEFERRED);
  assert.equal(written(), 0);
  rmSync(store);
});

void test("a scope usage error names the usage, whatever the key", () => {
  for (const key of ["--idempotency-key=", "--idempotency-key=k"]) {
    const refused = call(true, ["scope", key]);
    assert.equal(refused.status, 2);
    assert.deepEqual(call(false, ["scope", key]), refused);
  }
  assert.deepEqual(receipts(), []);
  const empty = call(true, [...plain, "--full", "--idempotency-key="]);
  assert.equal(empty.status, 1);
  assert.deepEqual(call(false, [...plain, "--full", "--idempotency-key="]), empty);
});

void test("a corrupt scope receipt is refused in the same words", () => {
  assert.equal(call(false, keyed(plain)).status, 0);
  writeFileSync(join(store, receipts()[0] ?? ""), "{");
  const refused = call(true, keyed(plain));
  assert.equal(refused.status, 1);
  assert.deepEqual(call(false, keyed(plain)), refused);
  writeFileSync(ledger, "");
});
