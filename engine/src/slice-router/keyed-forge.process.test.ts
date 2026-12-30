import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { after, test } from "node:test";

import {
  cleanRow,
  git,
  makeRepoFixture,
} from "../commands/landing/node-compositor-fixture.test.ts";
import {
  adapted,
  adapter,
  add,
  approve,
  ASSETS,
  call,
  DEFERRED,
  fresh,
  fx,
  keyed,
  live,
  manual,
  operations,
  range,
  receipt,
  receipts,
  REF,
  rows,
  state,
  store,
} from "./keyed-gates-fixture.test.ts";

// A keyed gate that reads or changes a forge (#617): the engine runs it once behind the receipt
// Python shares, and reserves the key before the forge can change.
const pr = join(state, "pr.json");
const effects = () => operations().filter((op) => op !== "read" && op !== "status").length;
const prepare = () => {
  approve();
  assert.equal(call(true, [...adapted, "--write-receipt", pr]).status, 0);
};
const unqueued = makeRepoFixture("## Orchestration\n- Repo-name: demo\n");
after(() => rmSync(unqueued.dir, { recursive: true, force: true }));
git(unqueued.repo, ["checkout", "-q", "-B", "feat", unqueued.head]);
const directly = adapted.map((arg) => (arg === fx.repo ? unqueued.repo : arg));
const approveUnqueued = () => {
  add(cleanRow(REF, unqueued.base, unqueued.head, "rev-15"));
  const seen = { ...range(unqueued.head), base: unqueued.base, merge_queue: false };
  writeFileSync(live, JSON.stringify(seen));
};

// A one-call landing asks for the status first, and reads the range it settled afterwards.
const once = join(fx.dir, "once");
const settled = join(state, "settled");
writeFileSync(
  once,
  `#!/bin/sh\nread -r req\nop=$(printf %s "$req" | sed 's/.*"operation": *"\\([a-z]*\\)".*/\\1/')\n` +
    `echo "$op" >> '${join(fx.dir, "calls")}'\ncase "$op" in\nread) cat '${live}';;\n` +
    `status) if [ -e '${settled}' ]; then cat '${settled}'; else echo '{"status":"not admitted"}'; fi;;\n` +
    `*) printf '{"status":"merged","head":"%s","base_ref":"main"}' "$(sed 's/.*"head":"\\([0-9a-f]*\\)".*/\\1/' '${live}')" > '${settled}';;\nesac\n`,
  { mode: 0o755 },
);
const inOneCall = (args: readonly string[]) => args.map((arg) => (arg === adapter ? once : arg));

type Case = { args: readonly string[]; before: () => void; status: number; effects?: number };
const CASES: Record<string, Case> = {
  "an adapter preflight": {
    args: [...adapted, "--write-receipt", pr],
    before: approve,
    status: 0,
  },
  "a preflight through a path with ..": {
    args: [...adapted, "--write-receipt", `${state}/../${basename(state)}/pr.json`],
    before: approve,
    status: 0,
  },
  "a preflight without a review": {
    args: [...adapted, "--write-receipt", pr],
    before: () => undefined,
    status: 3,
  },
  "a --forge-state preflight": {
    args: [...manual, "--target", REF, "--forge-state", live, "--write-receipt", pr],
    before: approve,
    status: 0,
  },
  "a queue with its receipt": {
    args: [...adapted, "--receipt", pr, "--operation", "queue"],
    before: prepare,
    status: 0,
    effects: 1,
  },
  "a merge with its receipt": {
    args: [...directly, "--receipt", pr, "--operation", "merge"],
    before: () => {
      approveUnqueued();
      const done = call(true, [...directly, "--write-receipt", pr]);
      assert.equal(done.status, 0, done.stdout + done.stderr);
    },
    status: 0,
    effects: 1,
  },
  "a one-call merge": {
    args: inOneCall([...directly, "--operation", "merge"]),
    before: approveUnqueued,
    status: 0,
    effects: 1,
  },
  "a receipt over a moved range": {
    args: [...adapted, "--receipt", pr, "--operation", "queue"],
    before: () => {
      prepare();
      writeFileSync(live, JSON.stringify(range(fx.base)));
    },
    status: 3,
  },
  "an unreadable forge": {
    args: [...adapted, "--write-receipt", pr],
    before: () => {
      approve();
      writeFileSync(live, "{");
    },
    status: 3,
  },
  "a --status before any queue": {
    args: [...adapted, "--status", "--receipt", pr],
    before: prepare,
    status: 0,
  },
  "a review-round --land with an adapter": {
    args: [
      ..."review-round --run-id rev-1 --result clean --evidence diff-ok --land --ref".split(" "),
      REF,
      ..."--reviewer claude:claude-opus-5-5@high --implementer codex:gpt-6-2-sol@low".split(" "),
      "--base",
      fx.base,
      "--head",
      fx.head,
      "--adapter",
      once,
    ],
    before: () => undefined,
    status: 0,
    effects: 1,
  },
};
/** The receipt in its own key order, without the read caches only the engine lists. Python takes the
 * range's first fields from a set, so their order changes with each of its runs. */
const stored = () => {
  const { files, forge_range: seen, ...rest } = receipt();
  const kept = files?.filter(({ path }) => !path.endsWith("-cache.json"));
  const fields = Object.entries(seen ?? {}).sort(([a], [b]) => (a < b ? -1 : 1));
  return [Object.keys(receipt()), JSON.stringify({ ...rest, files: kept }), fields];
};
for (const [label, { args, before, status, effects: count = 0 }] of Object.entries(CASES))
  void test(`${label}: both engines store one receipt and replay the other's`, () => {
    const seen = [true, false].map((python) => {
      fresh();
      before();
      const prior = operations().length;
      const first = call(python, keyed(args));
      assert.notDeepEqual(first, DEFERRED);
      assert.equal(first.status, status, first.stdout + first.stderr);
      assert.equal(effects(), count);
      const saved = stored();
      const events = rows().map(({ event }) => event);
      const ran = operations().slice(prior);
      for (const replay of [!python, python]) assert.deepEqual(call(replay, keyed(args)), first);
      assert.equal(effects(), count, "a replay changes nothing on the forge");
      assert.deepEqual(stored(), saved);
      return { first, saved, events, ran };
    });
    assert.deepEqual(seen[1], seen[0]);
  });

void test("a forge effect finds its key reserved, so a killed run is never repeated", () => {
  const seen = join(state, "reserved.json");
  const spy = join(fx.dir, "spy");
  writeFileSync(
    spy,
    `#!/bin/sh\nread -r req\ncase "$req" in\n*'"operation": "read"'*) cat '${live}';;\n` +
      `*) cat '${store}'/*.json > '${seen}'; kill -9 $PPID;;\nesac\n`,
    { mode: 0o755 },
  );
  const via = (args: readonly string[]) => args.map((arg) => (arg === adapter ? spy : arg));
  approveUnqueued();
  assert.equal(call(true, via([...directly, "--write-receipt", pr])).status, 0);
  const args = keyed(via([...directly, "--receipt", pr, "--operation", "merge"]));
  assert.equal(call(false, args).status, null);
  const reserved = JSON.parse(readFileSync(seen, "utf8")) as Record<string, unknown>;
  assert.deepEqual(Object.keys(reserved), ["fingerprint", "ledger"]);
  rmSync(seen);
  for (const python of [false, true]) {
    const held = call(python, args);
    assert.equal(held.status, 1);
    assert.ok(held.stdout.startsWith("action: inspect the interrupted mutation"), held.stdout);
  }
  assert.throws(() => readFileSync(seen), { code: "ENOENT" });
});

void test("a keyed forge call that must defer runs no adapter and leaves no store", () => {
  approve();
  const text = "providers: [{id: claude}]\npreferences: {review: {repo_transfers: {a: b}}}\n";
  writeFileSync(fx.assets, text);
  const args = keyed([...adapted, "--write-receipt", pr]);
  const held = call(false, args, { AO_ALLOW_PYTHON: "0" });
  assert.notEqual(held.status, 0);
  assert.deepEqual([operations(), receipts()], [[], []]);
  assert.throws(() => readFileSync(store), { code: "ENOENT" });
});

void test("a durable replay needs the admission the landing kept, and no transient file", () => {
  approveUnqueued();
  writeFileSync(
    fx.assets,
    ASSETS.replace("preferences:", "preferences:\n  daemon: {durability: on}"),
  );
  const args = keyed(inOneCall([...directly, "--operation", "merge"]));
  const first = call(false, args);
  assert.equal(first.status, 0, first.stdout + first.stderr);
  const files = receipt().files as { path: string; transient: boolean }[];
  for (const { path, transient } of files) if (transient) rmSync(path, { force: true });
  for (const python of [true, false]) assert.deepEqual(call(python, args), first);
  const kept = files.filter(({ path, transient }) => !transient && path.includes(".landing-"));
  assert.equal(kept.length, 1);
  rmSync(kept[0]?.path ?? "");
  const held = call(true, args);
  assert.equal(held.status, 1);
  assert.ok(held.stdout.startsWith(`action: restore ${kept[0]?.path} before`), held.stdout);
  assert.deepEqual(call(false, args), held);
  assert.equal(effects(), 1);
});

void test("an abbreviated key never lands without its receipt", () => {
  approveUnqueued();
  const args = [...inOneCall([...directly, "--operation", "merge"]), "--idempotency", "k"];
  assert.deepEqual(call(false, args), DEFERRED);
  assert.deepEqual([operations(), receipts()], [[], []]);
});

void test("a --clear-followup stays Python's until the landing itself clears one", () => {
  approve();
  const args = keyed([...manual, "--clear-followup", "fu-1"]);
  assert.deepEqual(call(false, args), DEFERRED);
  assert.deepEqual(receipts(), []);
});

void test("a forge call reuses no key of another range or operation", () => {
  prepare();
  const args = keyed([...adapted, "--receipt", pr, "--operation", "queue"]);
  assert.equal(call(false, args).status, 0);
  const done = operations().length;
  const other = call(false, keyed([...adapted, "--write-receipt", pr]));
  assert.ok(other.stdout.startsWith("action: reuse the original command"), other.stdout);
  assert.deepEqual(call(true, keyed([...adapted, "--write-receipt", pr])), other);
  assert.equal(operations().length, done);
});
