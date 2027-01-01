import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";

import { physical } from "./idempotency-durable.ts";
import { attempt, parseReceipt, settle, standing } from "./idempotency-receipt.ts";

const result = { status: 0, stdout: "saved\n", stderr: "" };
const storageError = "restore storage access and retry with the same idempotency key";

function fixture(t: TestContext) {
  const home = fs.realpathSync.native(fs.mkdtempSync(join(os.tmpdir(), "durable-unit-")));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const ledger = join(home, "new/sub/ledger");
  const receipt = join(home, "cfg/.idempotency/key.json");
  fs.mkdirSync(dirname(ledger), { recursive: true });
  fs.mkdirSync(dirname(receipt), { recursive: true });
  fs.writeFileSync(ledger, "row\n");
  const caller = { cwd: home, env: { HOME: home, TMPDIR: home } };
  const reservation = { fingerprint: "key", ledger };
  let calls = 0;
  const slot = {
    path: receipt,
    read: () => parseReceipt(fs.readFileSync(receipt, "utf8")),
    written: () => Date.now(),
    write: (text: string) => fs.writeFileSync(receipt, text),
  };
  function save(value: object = {}) {
    fs.writeFileSync(
      receipt,
      JSON.stringify({ ...reservation, result, streams: [ledger], files: [], ...value }),
    );
  }
  function replay(durable: boolean, current = ledger, fingerprint = "key") {
    return attempt((state) =>
      settle(
        slot,
        0,
        { fingerprint, ledger: current },
        () => {
          calls++;
          return { result, streams: [current], files: [] };
        },
        { durable: durable ? caller : undefined },
        state,
      ),
    );
  }
  const synced: string[] = [];
  let failing = "";
  let failingOpen = "";
  const descriptors = new Map<number, string>();
  const open = fs.openSync;
  t.mock.method(fs, "openSync", (...args: Parameters<typeof open>) => {
    if (args[0] === failingOpen) throw Object.assign(new Error("forced"), { code: "EMFILE" });
    const fd = open(...args);
    descriptors.set(fd, String(args[0]));
    return fd;
  });
  const realSync = fs.fsyncSync;
  t.mock.method(fs, "fsyncSync", (fd: number) => {
    const path = descriptors.get(fd);
    assert.ok(typeof path === "string");
    synced.push(path);
    if (path === failing) throw Object.assign(new Error("forced"), { code: "EIO" });
    realSync(fd);
  });
  save();
  return {
    home,
    ledger,
    receipt,
    caller,
    save,
    replay,
    synced,
    fail: (path = "") => {
      failing = path;
    },
    failOpen: (path = "") => {
      failingOpen = path;
    },
    calls: () => calls,
  };
}

await test("deleted folder blocks durable replay but not off replay", (t) => {
  const f = fixture(t);
  fs.rmSync(dirname(f.ledger), { recursive: true });
  assert.deepEqual(f.replay(true), { code: -32000, message: storageError });
  assert.deepEqual(f.replay(false), { result });
  assert.equal(f.calls(), 0);
});

await test("downgrade replay and off writes perform no sync", (t) => {
  const f = fixture(t);
  f.fail(f.ledger);
  assert.deepEqual(f.replay(false), { result });
  assert.equal(f.synced.length, 0);
  assert.equal(f.calls(), 0);
  const slot = {
    path: f.receipt,
    read: () => undefined,
    written: () => 0,
    write: (text: string) => fs.writeFileSync(f.receipt, text),
  };
  const outcome = settle(
    slot,
    0,
    { fingerprint: "new", ledger: f.ledger },
    () => ({ result, streams: [f.ledger], files: [] }),
    {},
    { published: false },
  );
  assert.deepEqual(outcome, { result });
  assert.equal(f.synced.length, 0);
});

await test("folder chain includes boundary and stops before its parent and root", (t) => {
  const f = fixture(t);
  assert.deepEqual(f.replay(true), { result });
  for (const path of [
    dirname(f.ledger),
    join(f.home, "new"),
    f.home,
    dirname(f.receipt),
    join(f.home, "cfg"),
  ])
    assert.ok(f.synced.includes(path), path);
  assert.ok(!f.synced.includes(dirname(f.home)));
  assert.ok(!f.synced.includes("/"));
  f.synced.length = 0;
  assert.deepEqual(f.replay(true), { result });
  assert.ok(f.synced.includes(join(f.home, "new")));
});

await test("legacy non-log receipt syncs current stream before replay", (t) => {
  const f = fixture(t);
  fs.writeFileSync(f.receipt, JSON.stringify({ fingerprint: "key", result }));
  f.fail(f.ledger);
  assert.deepEqual(f.replay(true), { code: -32000, message: storageError });
  f.fail();
  f.synced.length = 0;
  assert.deepEqual(f.replay(true), { result });
  assert.ok(f.synced.includes(f.ledger));
  assert.ok(f.synced.includes(f.receipt));
  assert.equal(fs.readFileSync(f.ledger, "utf8"), "row\n");
});

await test("missing atomic output blocks durable replay until restored", (t) => {
  const f = fixture(t);
  const output = join(f.home, "state");
  f.save({ files: [{ path: output, transient: false }] });
  assert.deepEqual(f.replay(true), {
    code: -32000,
    message: `restore ${output} before retrying with the same key`,
  });
  assert.deepEqual(f.replay(false), { result });
  fs.writeFileSync(output, "restored");
  f.synced.length = 0;
  assert.deepEqual(f.replay(true), { result });
  assert.ok(f.synced.includes(output));
});

await test("reserved replay syncs ledger and receipt without rerunning", (t) => {
  const f = fixture(t);
  fs.writeFileSync(f.receipt, JSON.stringify({ fingerprint: "key", ledger: f.ledger }));
  assert.deepEqual(f.replay(true), {
    code: -32000,
    message: "inspect the interrupted mutation and its receipt before retrying with a fresh key",
  });
  assert.ok(f.synced.includes(f.ledger));
  assert.ok(f.synced.includes(f.receipt));
  assert.equal(f.calls(), 0);
  assert.equal(fs.readFileSync(f.ledger, "utf8"), "row\n");
});

for (const variant of ["off", "on", "legacy"] as const) {
  await test(`retarget ${variant} receipt syncs ${variant === "legacy" ? "current" : "recorded"} path`, (t) => {
    const f = fixture(t);
    const original = f.ledger;
    assert.deepEqual(f.replay(variant === "on"), { result });
    f.synced.length = 0;
    const other = join(f.home, "other");
    fs.writeFileSync(other, "other\n");
    if (variant === "legacy")
      fs.writeFileSync(f.receipt, JSON.stringify({ fingerprint: "key", result }));
    const link = join(f.home, "ledger-link");
    fs.symlinkSync(original, link);
    fs.unlinkSync(link);
    fs.symlinkSync(other, link);
    const current = physical(link);
    const expected = variant === "legacy" ? other : original;
    f.fail(expected);
    f.synced.length = 0;
    assert.deepEqual(f.replay(false, current), { result });
    assert.equal(f.synced.length, 0);
    assert.deepEqual(f.replay(true, current), { code: -32000, message: storageError });
    f.fail();
    f.synced.length = 0;
    assert.deepEqual(f.replay(true, current), { result });
    assert.ok(f.synced.includes(expected));
    assert.ok(!f.synced.includes(expected === other ? original : other));
    if (variant !== "legacy") {
      fs.unlinkSync(original);
      assert.deepEqual(f.replay(true, current), { code: -32000, message: storageError });
    }
  });
}

await test("upgrade replay syncs ledger and parent, and rejects missing ledger", (t) => {
  const f = fixture(t);
  assert.deepEqual(f.replay(false), { result });
  f.fail(f.ledger);
  assert.deepEqual(f.replay(true), { code: -32000, message: storageError });
  f.fail();
  f.synced.length = 0;
  assert.deepEqual(f.replay(true), { result });
  assert.ok(f.synced.includes(f.ledger));
  assert.ok(f.synced.includes(dirname(f.ledger)));
  assert.equal(fs.readFileSync(f.ledger, "utf8"), "row\n");
  fs.unlinkSync(f.ledger);
  assert.deepEqual(f.replay(true), { code: -32000, message: storageError });
});

await test("recorded parent replaced by link blocks durable replay", (t) => {
  const f = fixture(t);
  fs.renameSync(dirname(f.ledger), join(f.home, "original"));
  const other = join(f.home, "other");
  fs.mkdirSync(other);
  fs.writeFileSync(join(other, "ledger"), "other\n");
  fs.symlinkSync(other, dirname(f.ledger));
  assert.deepEqual(f.replay(true), { code: -32000, message: storageError });
  assert.ok(!f.synced.includes(join(other, "ledger")));
  assert.deepEqual(f.replay(false), { result });
});

await test("new key after failed parent sync retries ancestors", (t) => {
  const f = fixture(t);
  const parent = join(f.home, "new");
  f.fail(parent);
  assert.deepEqual(f.replay(true), { code: -32000, message: storageError });
  f.save({ fingerprint: "next" });
  assert.deepEqual(f.replay(true, f.ledger, "next"), { code: -32000, message: storageError });
  f.fail();
  f.synced.length = 0;
  assert.deepEqual(f.replay(true, f.ledger, "next"), { result });
  assert.ok(f.synced.includes(parent));
});

await test("open failure keeps the ledger sync obligation on retry", (t) => {
  const f = fixture(t);
  f.failOpen(f.ledger);
  assert.deepEqual(f.replay(true), { code: -32000, message: storageError });
  f.failOpen();
  f.fail(f.ledger);
  assert.deepEqual(f.replay(true), { code: -32000, message: storageError });
  f.fail();
  f.synced.length = 0;
  assert.deepEqual(f.replay(true), { result });
  assert.ok(f.synced.includes(f.ledger));
  assert.equal(fs.readFileSync(f.ledger, "utf8"), "row\n");
  assert.equal(f.calls(), 0);
});

await test("a receipt that is gone when it is read leaves a first run", () => {
  const slot = { path: "", read: () => undefined, written: () => 0, write: () => undefined };
  assert.equal(standing(slot, 1, "key"), "rerun");
});
