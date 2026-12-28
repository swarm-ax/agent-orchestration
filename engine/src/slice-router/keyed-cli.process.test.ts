import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readlinkSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import {
  assets,
  bridge,
  effects,
  env,
  flags,
  frame,
  hold,
  home,
  key,
  ledger,
  lock,
  log,
  options,
  parse,
  read,
  receipt,
  result,
  root,
  run as rpc,
  state,
} from "../../tooling/tests/rpc-key-fixture.ts";
import { tree } from "./host-shape/tree.ts";

// A keyed CLI call on Node and on Python (#618 B2c): the same receipt, lock, output and exit code.
// The engine's own Python child is replaced by one that exits 97, so a deferral is never mistaken
// for an engine answer.
const DEFERRED = 97;
const cli = fileURLToPath(new URL("../cli.ts", import.meta.url));
const preload = new URL("../../tooling/tests/rpc-key-preload.ts", import.meta.url).href;
type Extra = Record<string, string>;
const isPython = [true, false];
const name = (python: boolean) => (python ? "Python" : "Node");

function launch(python: boolean, args: readonly string[], extra: Extra = {}) {
  const stub = join(home, "stub");
  mkdirSync(stub, { recursive: true });
  writeFileSync(join(stub, "python3"), `#!/bin/sh\nexit ${DEFERRED}\n`, { mode: 0o755 });
  const hook = extra.TEST_RECEIPT === undefined && extra.TEST_FSYNC === undefined;
  return python
    ? { file: "python3", argv: ["-IB", bridge, "--cli", ...args], env: { ...env, ...extra } }
    : {
        file: process.execPath,
        argv: [...(hook ? [] : ["--import", preload]), cli, ...args],
        env: { ...env, AO_ENGINE: "ts", ...extra, PATH: `${stub}:${env.PATH}` },
      };
}
function call(python: boolean, args: readonly string[], extra: Extra = {}) {
  const { file, argv, env: vars } = launch(python, args, extra);
  const done = spawnSync(file, argv, { ...options, env: vars, encoding: "utf8" });
  assert.ifError(done.error);
  return { status: done.status, stdout: done.stdout, stderr: done.stderr };
}
/** The host without what only the engine's side creates: the stub and its call record. */
const host = () =>
  Object.fromEntries(
    Object.entries(tree(home)).filter(
      ([path]) => !path.startsWith("stub") && !path.includes("/engine-calls"),
    ),
  );

const plan = join(state, "plans", "harvest.md");
const keyed = (args: readonly string[], k = key) => [...args, "--idempotency-key", k];
const friction = ["log", ...flags];
const edit = ["item", "harvest", "item-7", "--state", "in progress", "--note", "recogido otoño"];
const forms = [
  { args: friction, count: effects },
  { args: edit, count: () => Number(read(plan).includes("recogido")) },
];
const undispatch = () => unlinkSync(plan + ".dispatch.json");
const durable = () =>
  writeFileSync(
    assets,
    read(assets).replace("preferences:", "preferences:\n  daemon:\n    durability: on"),
  );

for (const { args, count } of forms)
  for (const python of isPython)
    void test(`${args[0]}: ${name(!python)} replays ${name(python)}'s keyed call`, () => {
      undispatch();
      const first = call(python, keyed(args));
      assert.equal(first.status, 0, first.stdout + first.stderr);
      assert.equal(count(), 1);
      const before = host();
      assert.deepEqual(call(!python, keyed(args)), first);
      const equals = [args[0] ?? "", `--idempotency-key=${key}`, ...args.slice(1)];
      assert.deepEqual(call(!python, equals), first);
      assert.deepEqual(host(), before);
      assert.equal(count(), 1);
    });

void test("the CLI and the RPC worker share one receipt", () => {
  const first = call(false, keyed(friction));
  assert.deepEqual(result(rpc(false, frame(log()))), first);
  assert.equal(effects(), 1);
});

void test("a recorded refusal keeps its exit code and one new-key hint", () => {
  const args = keyed(["log", "--event", "friction"]);
  const first = call(false, args);
  assert.equal(first.status, 1);
  assert.equal(first.stdout.split("use a new --idempotency-key").length, 2);
  assert.deepEqual(call(true, args), first);
  const turn = ["operator-turn", "acquire", "--resource", "r", "--owner", "o", "--operation", "x"];
  const refused = call(false, keyed(turn, "turn"));
  assert.equal(refused.status, 1);
  assert.deepEqual(refused, call(true, keyed(turn, "oracle")));
});

const RECEIPTS: Record<string, { text?: string; says: string; extra?: Extra; key?: string }> = {
  conflict: { text: '{"fingerprint":"other"}', says: "reuse the original command" },
  interrupted: { says: "inspect the interrupted mutation" },
  unreadable: { text: "{", says: "inspect the unreadable" },
  invalid: { text: '{"fingerprint":1}', says: "inspect the invalid" },
  "bad result": {
    text: '{"fingerprint":"x","result":{"status":true,"stdout":"","stderr":""}}',
    says: "inspect the invalid",
  },
  "bad key": { text: "{}", says: "pass a 1–128 character", key: "a b" },
  "bad retention": {
    text: "{}",
    says: "set AO_IDEMPOTENCY_RETENTION_DAYS",
    extra: { AO_IDEMPOTENCY_RETENTION_DAYS: "0" },
  },
};
for (const [label, { text, says, extra, key: k = key }] of Object.entries(RECEIPTS))
  void test(`${label}: both engines refuse with the same line and touch nothing`, () => {
    call(true, keyed(friction));
    const { fingerprint, ledger: path } = parse(read(receipt()));
    writeFileSync(receipt(), text ?? JSON.stringify({ fingerprint, ledger: path }));
    const before = host();
    const oracle = call(true, keyed(friction, k), extra);
    assert.equal(oracle.status, 1);
    assert.ok(oracle.stdout.startsWith(`action: ${says}`), oracle.stdout);
    assert.deepEqual(call(false, keyed(friction, k), extra), oracle);
    assert.deepEqual(host(), before);
    assert.equal(effects(), 1);
  });

function start(python: boolean, args: readonly string[], extra: Extra = {}) {
  const { file, argv, env: vars } = launch(python, args, extra);
  const child = spawn(file, argv, { ...options, env: vars });
  const closed = once(child, "close") as Promise<[number | null, NodeJS.Signals | null]>;
  let out = "";
  child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString()));
  return { child, closed, output: () => out };
}

for (const { args, count } of forms)
  void test(`${args[0]}: Node and Python racing for one key run the mutation once`, async () => {
    undispatch();
    mkdirSync(root, { mode: 0o700 });
    const release = hold(lock());
    const pair = isPython.map((python) => start(python, keyed(args)));
    try {
      for (const { child } of pair) await waits(child.pid);
      assert.equal(count(), 0);
    } finally {
      release();
    }
    const exits = await Promise.all(pair.map(({ closed }) => closed));
    assert.deepEqual(exits, [
      [0, null],
      [0, null],
    ]);
    assert.equal(pair[0]?.output(), pair[1]?.output());
    assert.equal(count(), 1);
  });

/** Until the process has the lock file open, on hosts that can show it. */
async function waits(pid: number | undefined) {
  if (process.platform !== "linux") return delay(500);
  const dir = `/proc/${pid}/fd`;
  for (let left = 800; left > 0; left--) {
    try {
      if (readdirSync(dir).some((fd) => readlinkSync(`${dir}/${fd}`) === lock())) return undefined;
    } catch {
      // A descriptor closed while it was listed, or the process has not started its fd table.
    }
    await delay(10);
  }
  return assert.fail("never opened the shared lock");
}

for (const { args, count } of forms)
  for (const phase of ["before", "after"])
    void test(`${args[0]}: SIGKILL ${phase} the effect leaves a key neither engine reruns`, async () => {
      undispatch();
      const child = start(false, keyed(args), { TEST_RECEIPT: receipt(), TEST_PHASE: phase });
      while (!child.output().includes("paused\n")) {
        assert.equal(child.child.exitCode, null);
        await delay(10);
      }
      child.child.kill("SIGKILL");
      assert.deepEqual(await child.closed, [null, "SIGKILL"]);
      const done = phase === "after" ? 1 : 0;
      const pending = read(receipt());
      const oracle = call(true, keyed(args));
      assert.ok(oracle.stdout.startsWith("action: inspect the interrupted mutation"));
      assert.deepEqual(call(false, keyed(args)), oracle);
      assert.equal(read(receipt()), pending);
      assert.equal(count(), done);
    });

void test("a failure after the reservation is terminal and never reaches Python", () => {
  unlinkSync(ledger);
  const extra = { TEST_RECEIPT: receipt(), TEST_LEDGER: ledger, TEST_PHASE: "create" };
  const failed = call(false, keyed(friction), extra);
  assert.equal(failed.status, 1);
  assert.deepEqual(failed, call(true, keyed(friction)));
  assert.equal(existsSync(ledger), false);
});

// Order matters: a directory entry synced before its file could name lost bytes after a crash.
for (const { args, count } of forms)
  void test(`${args[0]}: durability syncs contents and receipt before folders, deepest first`, () => {
    undispatch();
    durable();
    const journal = join(home, "journal");
    const contents =
      args === edit ? [receipt(), plan] : [ledger, `${ledger}.archive-0000000000000001`, receipt()];
    const plans = args === edit ? [join(state, "plans")] : [];
    const folders = [root, ...plans, state, join(home, ".config"), home];
    const expected = [...contents, ...folders.sort((a, b) => b.length - a.length)];
    const extra = { TEST_FSYNC: journal };
    const first = call(false, keyed(args), extra);
    assert.equal(first.status, 0, first.stdout);
    assert.deepEqual(read(journal).trimEnd().split("\n").slice(-expected.length), expected);
    unlinkSync(journal);
    assert.deepEqual(call(false, keyed(args), extra), first);
    assert.deepEqual(read(journal).trimEnd().split("\n"), expected);
    assert.deepEqual(call(true, keyed(args)), first);
    assert.equal(count(), 1);
  });

for (const fail of ["receipt", "archive", "folder"])
  void test(`durability: an unsynced ${fail} is refused and the retry replays`, () => {
    durable();
    const path =
      { receipt: receipt(), archive: `${ledger}.archive-0000000000000001`, folder: root }[fail] ??
      "";
    const extra = { TEST_FSYNC: join(home, "journal"), TEST_FAIL: path };
    const failed = call(false, keyed(friction), extra);
    const says = "action: restore storage access and retry with the same idempotency key\n";
    assert.deepEqual(failed, { status: 1, stdout: says, stderr: "" });
    assert.deepEqual(call(false, keyed(friction), extra), failed);
    const retry = call(true, keyed(friction));
    assert.equal(retry.status, 0);
    assert.deepEqual(call(false, keyed(friction)), retry);
    assert.equal(effects(), 1);
  });

const LOST: Record<string, () => void> = {
  "a deleted plan": () => unlinkSync(plan),
  "malformed outputs": () =>
    writeFileSync(receipt(), read(receipt()).replace('"transient": false', '"transient": 0')),
  "a foreign stream": () =>
    writeFileSync(receipt(), read(receipt()).replace('"streams": []', '"streams": ["/x"]')),
  "a rotated ledger": () => {
    renameSync(ledger, `${ledger}.archive-0000000000000002`);
    const text = read(receipt()).replace('"streams": []', `"streams": [${JSON.stringify(ledger)}]`);
    writeFileSync(receipt(), text);
  },
};
for (const [label, damage] of Object.entries(LOST))
  void test(`durability: ${label} answers a replay as Python does`, () => {
    undispatch();
    durable();
    assert.equal(call(true, keyed(edit)).status, 0);
    damage();
    const before = host();
    const oracle = call(true, keyed(edit));
    const replay = call(false, keyed(edit));
    assert.deepEqual(replay, oracle);
    assert.equal(oracle.status, label === "a rotated ledger" ? 0 : 1);
    const after = host();
    for (const path of Object.keys(after))
      if (path.endsWith(".lock.sqlite")) before[path] ??= after[path] ?? "";
    assert.deepEqual(after, before);
  });

void test("durability follows the default assets, not --assets", () => {
  durable();
  const other = join(home, "other");
  mkdirSync(other);
  writeFileSync(join(other, "assets.yaml"), "");
  const journal = join(home, "journal");
  const args = keyed([...friction, "--assets", join(other, "assets.yaml")]);
  assert.equal(call(false, args, { TEST_FSYNC: journal }).status, 0);
  assert.ok(read(journal).includes(join(other, "ledger.jsonl")));
});

void test("an engine that may not own the receipt leaves the call to Python untouched", () => {
  const before = host();
  const deferred = { status: DEFERRED, stdout: "", stderr: "" };
  // R4 turns the stage on; until then only an explicit `ts` engine runs a keyed mutation.
  assert.deepEqual(call(false, keyed(friction), { AO_ENGINE: "hybrid" }), deferred);
  assert.deepEqual(call(false, keyed(friction), { AO_ENGINE: "python" }), deferred);
  // Removing the key would hand `item-7` to --note.
  const bridged = ["item", "harvest", "--note", "--idempotency-key", key, "item-7"];
  assert.notEqual(call(false, bridged).status, 0);
  assert.deepEqual(call(false, keyed(["log", "--event", "revert"])), deferred);
  assert.deepEqual(call(false, [...keyed(friction), "--idempotency-key", "b"]), deferred);
  assert.deepEqual(host(), before);
  appendFileSync(assets, "\n");
});
