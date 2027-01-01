import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import {
  adapted,
  approve,
  ASSETS,
  bound,
  call,
  checked,
  DEFERRED,
  fx,
  keyed,
  operations,
  pass,
  pick,
  state,
  store,
  written,
} from "./keyed-gates-fixture.test.ts";

// A keyed gate reads the receipt store before it uses it (#3565): a call left to Python finds the
// store as it was, and no forge was asked.
const files = () => (existsSync(store) ? readdirSync(store).sort() : undefined);
const preflight = [...adapted, "--write-receipt", join(state, "pr.json")];
const queue = [...adapted, "--receipt", join(state, "pr.json"), "--operation", "queue"];

/** Another key's expired result that only its owner may read: Python's sweep stops there. */
function unreadable() {
  mkdirSync(store, { recursive: true });
  rmSync(join(store, ".sweep"), { force: true });
  const path = join(store, "ab".repeat(32) + ".json");
  writeFileSync(path, "{}");
  utimesSync(path, 1, 1);
  chmodSync(path, 0);
}
function untouched(args: readonly string[], key = "k") {
  const before = { files: files(), rows: written(), operations: operations().length };
  assert.deepEqual(call(false, [...args, "--idempotency-key", key]), DEFERRED);
  assert.deepEqual({ files: files(), rows: written(), operations: operations().length }, before);
}

for (const [name, args, stored] of [
  ["a first dispatch-check", bound, false],
  ["a stored dispatch-check", bound, true],
  ["a stored preflight", preflight, true],
] as const)
  void test(`${name} is Python's while its sweep cannot read an expired result`, () => {
    if (args === preflight) approve();
    if (stored) assert.equal(call(true, keyed(args)).status, 0);
    unreadable();
    untouched(args);
    const { status, stdout } = call(true, keyed(args));
    assert.equal(status, 1);
    assert.ok(stdout.startsWith("action: restore access to the idempotency receipts directory"));
  });

void test("a store that refuses a key before Python writes gives Python's refusal", () => {
  mkdirSync(join(store, ".sweep.lock"), { recursive: true });
  const refused = call(true, keyed(bound));
  assert.equal(refused.status, 1);
  assert.deepEqual(call(false, keyed(bound)), refused);
  assert.deepEqual(files(), [".sweep.lock"]);
});

void test("a first forge call leaves no store and no lock behind", () => {
  approve();
  for (const args of [preflight, queue]) untouched(args);
  assert.equal(files(), undefined);
  mkdirSync(store);
  for (const args of [preflight, queue]) untouched(args);
});

void test("a closed state directory keeps what writes nothing beside the store on Node", () => {
  const dispatched = call(true, keyed(bound));
  chmodSync(state, 0o500);
  try {
    assert.deepEqual(call(false, keyed(bound)), dispatched);
    const select = [...pick, "--idempotency-key", "k2"];
    const answer = call(false, select);
    assert.notDeepEqual(answer, DEFERRED);
    assert.deepEqual(call(true, select), answer);
  } finally {
    chmodSync(state, 0o700);
  }
});

void test("a closed state directory does not change the refusal of a used key", () => {
  approve();
  assert.equal(call(true, keyed(bound)).status, 0);
  chmodSync(state, 0o500);
  try {
    for (const args of [preflight, checked]) {
      const conflict = call(true, keyed(args));
      assert.ok(conflict.stdout.includes("reuse the original command"));
      assert.deepEqual(call(false, keyed(args)), conflict);
    }
  } finally {
    chmodSync(state, 0o700);
  }
});

void test("a closed state directory keeps a stored self-review on Node", () => {
  const counted = call(true, keyed(pass));
  assert.equal(counted.status, 0);
  chmodSync(state, 0o500);
  try {
    assert.deepEqual(call(false, keyed(pass)), counted);
  } finally {
    chmodSync(state, 0o700);
  }
});

void test("a closed state directory keeps a stored hold and a stored queue operation on Node", () => {
  const held = call(true, keyed(checked));
  assert.notEqual(held.status, 0);
  approve();
  assert.equal(call(true, [...preflight, "--idempotency-key", "k2"]).status, 0);
  const queued = [...queue, "--idempotency-key", "k3"];
  assert.equal(call(true, queued).status, 0);
  chmodSync(state, 0o500);
  try {
    assert.deepEqual(call(false, keyed(checked)), held);
    const again = call(true, queued);
    assert.equal(again.status, 0);
    assert.deepEqual(call(false, queued), again);
  } finally {
    chmodSync(state, 0o700);
  }
});

void test("a closed state directory leaves first runs and a stored preflight to Python", () => {
  approve();
  assert.equal(call(true, keyed(preflight)).status, 0);
  chmodSync(state, 0o500);
  try {
    untouched(preflight);
    for (const args of [bound, pass])
      assert.deepEqual(call(false, [...args, "--idempotency-key", "k2"]), DEFERRED);
    assert.equal(files()?.filter((name) => name.startsWith("lock-")).length, 1);
  } finally {
    chmodSync(state, 0o700);
  }
});

const log = "log --event friction --ref beds --repo demo --note slow".split(" ");

void test("a closed state directory leaves a first log to Python and keeps a stored one on Node", () => {
  const logged = call(true, keyed(log));
  assert.equal(logged.status, 0);
  chmodSync(state, 0o500);
  try {
    untouched(log, "k2");
    assert.deepEqual(call(false, keyed(log)), logged);
  } finally {
    chmodSync(state, 0o700);
  }
});

void test("a closed state directory keeps a stored clear-followup on Node", () => {
  approve();
  writeFileSync(
    fx.assets,
    ASSETS + "followups:\n  - {ref: current-task, kind: preferred-review, needs: T1}\n",
  );
  const high = checked.map((arg) => (arg === "low" ? "high" : arg));
  const clear = keyed([...high, "--clear-followup", "current-task"]);
  const cleared = call(true, clear);
  assert.equal(cleared.status, 0, cleared.stdout);
  chmodSync(state, 0o500);
  try {
    assert.deepEqual(call(false, clear), cleared);
  } finally {
    chmodSync(state, 0o700);
  }
});

void test("a closed state directory keeps the refusal of a keyed operator-turn on Node", () => {
  const acquire = "operator-turn acquire --resource host-x --owner me --operation upgrade";
  const [theirs, ours] = [true, false].map((python) => {
    rmSync(store, { recursive: true, force: true });
    mkdirSync(store);
    chmodSync(state, 0o500);
    try {
      return [call(python, keyed(acquire.split(" "))), files()];
    } finally {
      chmodSync(state, 0o700);
    }
  });
  assert.deepEqual(ours, theirs);
  assert.ok(JSON.stringify(theirs).includes("run it without --idempotency-key"));
});

void test("without Python a first select its handler leaves names the reason and leaves no store", () => {
  const args = keyed([...pick, "--catalog", "missing.yaml"]);
  const refused = call(false, args, { AO_ALLOW_PYTHON: "0" });
  assert.equal(refused.status, 1);
  const told = refused.stdout + refused.stderr;
  assert.ok(told.includes("recording with alternate select inputs"), told);
  assert.equal(files(), undefined);
});
