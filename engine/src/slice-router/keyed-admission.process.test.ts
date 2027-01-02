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
  crossFamily,
  DEFERRED,
  fx,
  keyed,
  LEVEL,
  OFFERS,
  operations,
  pass,
  pick,
  PLAN,
  state,
  store,
  written,
} from "./keyed-gates-fixture.test.ts";
import { unkeyed } from "./keyed-gates.ts";

// A keyed gate reads the receipt store before it uses it (#3565): a call left to Python finds the
// store as it was, and no forge was asked.
const files = () => (existsSync(store) ? readdirSync(store).sort() : undefined);
const preflight = [...adapted, "--write-receipt", join(state, "pr.json")];
const queue = [...adapted, "--receipt", join(state, "pr.json"), "--operation", "queue"];

/** Another key's expired result. */
function expired(digest: string) {
  const path = join(store, digest + ".json");
  writeFileSync(path, '{"fingerprint": "f", "result": {"status": 0, "stdout": "", "stderr": ""}}');
  utimesSync(path, 1, 1);
  return path;
}
/** One that nobody may read: Python's sweep stops there. */
function unreadable() {
  mkdirSync(store, { recursive: true });
  rmSync(join(store, ".sweep"), { force: true });
  chmodSync(expired("ab".repeat(32)), 0);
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
  void test(`${name} answers like Python, twice, when its sweep cannot read an expired result`, () => {
    if (args === preflight) approve();
    // With a hand-over, the second would say so and the third would name AO_ALLOW_PYTHON.
    const [theirs, ours, alone] = [true, false, false].map((python, i) => {
      rmSync(store, { recursive: true, force: true });
      if (stored) assert.equal(call(true, keyed(args)).status, 0);
      unreadable();
      for (const digit of "123") expired(digit.repeat(64));
      const rows = written();
      return [1, 2].map(() => {
        const env = i === 2 ? { AO_ALLOW_PYTHON: "0" } : {};
        const { status, stdout } = call(python, keyed(args), env);
        return { status, stdout, files: files(), rows: written() - rows };
      });
    });
    assert.deepEqual(ours, theirs);
    assert.deepEqual(alone, theirs);
    assert.deepEqual([theirs?.[0]?.status, theirs?.[0]?.rows, theirs?.[1]?.status], [1, 0, 0]);
    const told = theirs?.[0]?.stdout ?? "";
    assert.ok(told.startsWith("action: restore access to the idempotency receipts"));
  });

void test("a store that refuses a key before Python writes gives Python's refusal", () => {
  mkdirSync(join(store, ".sweep.lock"), { recursive: true });
  const refused = call(true, keyed(bound));
  assert.equal(refused.status, 1);
  assert.deepEqual(call(false, keyed(bound)), refused);
  assert.deepEqual(files(), [".sweep.lock"]);
});

void test("a first forge call that is Python's leaves no store and no lock behind", () => {
  approve();
  const python = [preflight, queue].map((args) => [...args, "--plan-ref", "beds"]);
  for (const args of python) untouched(args);
  assert.equal(files(), undefined);
  mkdirSync(store);
  for (const args of python) untouched(args);
});

void test("an item whose plan directory is closed is Python's before the store exists", () => {
  const plans = join(state, "plans");
  mkdirSync(plans);
  writeFileSync(join(plans, "demo.md"), PLAN);
  const note = ["item", "demo", "one", "--state", "in progress", "--note", "started"];
  const missing = ["item", "demo", "two", "--note", "started"];
  chmodSync(plans, 0o500);
  try {
    for (const args of [note, missing]) untouched(args);
  } finally {
    chmodSync(plans, 0o700);
  }
  assert.equal(files(), undefined);
  assert.equal(call(false, keyed(note)).status, 0);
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

void test("a used key whose lock file is gone keeps its refusal on Node", () => {
  approve();
  assert.equal(call(true, keyed(bound)).status, 0);
  const lock = join(store, files()?.find((name) => name.startsWith("lock-")) ?? "");
  const [theirs, ours] = [true, false].map((python) =>
    [preflight, checked].map((args) => {
      rmSync(lock, { force: true });
      return call(python, keyed(args));
    }),
  );
  for (const { stdout } of theirs ?? []) assert.ok(stdout.includes("reuse the original command"));
  assert.deepEqual(ours, theirs);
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

const high = checked.map((arg) => (arg === "low" ? "high" : arg));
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
  const args = keyed([...pick, "--plans-dir", "plans"]);
  const refused = call(false, args, { AO_ALLOW_PYTHON: "0" });
  assert.equal(refused.status, 1);
  const told = refused.stdout + refused.stderr;
  assert.ok(told.includes("recording with alternate select inputs"), told);
  assert.equal(files(), undefined);
});

void test("a query that would write a cache is left to Python before the store changes", () => {
  untouched(["select", ...OFFERS, "--role", "implementer", ...LEVEL, "--plans-dir", "."]);
  assert.equal(files(), undefined);
});

void test("a land-check that stops under the ledger lock ends with a key as it does without one", () => {
  crossFamily();
  const args = [...high, "--catalog", "missing.yaml"];
  const plain = call(false, args);
  const answer = call(false, keyed(args));
  assert.equal(answer.status, plain.status);
  assert.ok(answer.stdout.startsWith(plain.stdout.trimEnd()), answer.stdout);
  assert.equal(files() === undefined, plain.status === DEFERRED.status);
});

void test("a stored result whose new check is left to Python leaves the store as it was", () => {
  approve();
  assert.equal(call(true, keyed(high)).status, 0);
  rmSync(join(store, ".sweep"));
  writeFileSync(fx.assets, ASSETS.replace("review:", "review:\n    chain_plan: advisory"));
  untouched(high);
});

void test("only a defer or argparse's own refusal is answered outside the store", () => {
  const answer = (exitCode: number, stderr: string) =>
    unkeyed({ status: "handled", exitCode, stdout: "", stderr });
  assert.deepEqual(
    [answer(2, "usage: x\n"), answer(2, "x\n"), answer(1, "usage: x\n")],
    [true, false, false],
  );
  assert.deepEqual([unkeyed({ status: "defer", reason: "x" }), unkeyed(undefined)], [true, false]);
});

void test("arguments argparse refuses are refused at once and leave no store", () => {
  const args = keyed([...pass, "--rubric", "bogus"]);
  const refused = call(true, args);
  assert.equal(refused.status, 2);
  const { status, stderr } = call(false, args);
  assert.deepEqual([status, stderr.split("\n").at(-2)], [2, refused.stderr.split("\n").at(-2)]);
  assert.equal(files(), undefined);
});
