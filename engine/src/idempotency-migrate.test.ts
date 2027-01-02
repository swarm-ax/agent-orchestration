import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import {
  migrateReceipts,
  postCutReceipts,
  transition,
  writtenTick,
} from "./idempotency-migrate.ts";
import { pythonRegex } from "./parity/regex.ts";

void test("unsupported exchange preserves the legacy authority", (t) => {
  const home = fs.mkdtempSync(join(tmpdir(), "legacy-"));
  t.after(() => fs.rmSync(home, { recursive: true }));
  const root = join(home, ".idempotency");
  fs.mkdirSync(root, { mode: 0o700 });
  const legacy = fs.statSync(root);
  assert.throws(() => migrateReceipts(root), pythonRegex("keep the receipt directory intact"));
  assert.equal(fs.statSync(root).ino, legacy.ino);
});

void test("public name and attempt determine the only safe next step", () => {
  for (const [root, attempt, next] of [
    ["missing", "none", "open"],
    ["missing", "regular", null],
    ["missing", "directory", null],
    ["directory", "none", "exchange"],
    ["directory", "regular", "revoke"],
    ["directory", "directory", null],
    ["file", "none", "open"],
    ["file", "regular", null],
    ["file", "directory", "resume"],
  ] as const)
    assert.deepEqual(
      transition(root, attempt),
      next ? { ok: true, next } : { ok: false, error: "illegal-transition" },
    );
});

function swapped(home: string) {
  const root = join(home, ".idempotency");
  const legacy = join(home, "legacy");
  fs.mkdirSync(legacy, { mode: 0o700 });
  const { dev, ino } = fs.statSync(legacy, { bigint: true });
  // Simulate the persisted name and marker from before device renumbering.
  const tag = `.idempotency.exchange-${dev + 1n}-${ino}-12345678-1234-4123-8123-123456789abc`;
  const path = join(home, tag);
  fs.renameSync(legacy, path);
  fs.writeFileSync(root, tag, { mode: 0o600 });
  return { root, path };
}
const names = ["key1", "key1226"].map((key) => createHash("sha256").update(key).digest("hex"));
const bodies = [
  JSON.stringify({ fingerprint: "pending" }),
  JSON.stringify({ fingerprint: "done", result: { status: 0, stdout: "saved", stderr: "" } }),
];
function seed(path: string) {
  return names.map((name, i) => {
    const file = join(path, name + ".json");
    fs.writeFileSync(file, bodies[i] ?? "", { mode: 0o600 });
    fs.utimesSync(file, 1, 946684800.123456);
    return file;
  });
}

void test("resume after exchange and device renumbering imports both keys at exact expiry", (t) => {
  const home = fs.mkdtempSync(join(tmpdir(), "resume-"));
  t.after(() => fs.rmSync(home, { recursive: true }));
  const { root, path } = swapped(home);
  const expected = seed(path).map((_, i) => ({
    name: names[i],
    body: bodies[i],
    finished: i,
    written_ms: 946684800124,
  }));
  const marker = fs.readFileSync(root, "utf8");
  const { ino } = fs.statSync(path, { bigint: true });
  const wrong = marker.replace(
    pythonRegex(String.raw`^(.*\.exchange-[0-9]+-)[0-9]+`),
    (_match, prefix: string) => prefix + String(ino + 1n),
  );
  const wrongPath = join(home, wrong);
  fs.renameSync(path, wrongPath);
  fs.writeFileSync(root, wrong);
  assert.throws(() => migrateReceipts(root), pythonRegex("ambiguous receipt migration"));
  assert.equal(fs.readFileSync(root, "utf8"), wrong);
  assert.equal(fs.statSync(wrongPath, { bigint: true }).ino, ino);
  fs.renameSync(wrongPath, path);
  fs.writeFileSync(root, marker);
  migrateReceipts(root);
  assert.ok(!fs.existsSync(path));
  migrateReceipts(root);
  const db = new DatabaseSync(root);
  try {
    assert.deepEqual(
      db
        .prepare("SELECT * FROM receipts ORDER BY finished")
        .all()
        .map((row) => ({ ...row })),
      expected,
    );
  } finally {
    db.close();
  }
});

void test("after publication, an inclusion mismatch preserves every remaining original", (t) => {
  const home = fs.mkdtempSync(join(tmpdir(), "partial-"));
  t.after(() => fs.rmSync(home, { recursive: true }));
  const { root, path } = swapped(home);
  seed(path);
  const backup = join(home, "copy");
  fs.mkdirSync(backup, { mode: 0o700 });
  migrateReceipts(root);
  const info = fs.statSync(backup);
  const remaining = join(
    home,
    `.idempotency.exchange-${info.dev}-${info.ino}-12345678-1234-4123-8123-123456789abc`,
  );
  fs.renameSync(backup, remaining);
  const files = seed(remaining);
  fs.unlinkSync(files[0] ?? "");
  const file = files[1] ?? "";
  fs.writeFileSync(file, bodies[0] ?? "");
  assert.throws(() => migrateReceipts(root), pythonRegex("ambiguous"));
  assert.equal(fs.readFileSync(file, "utf8"), bodies[0]);
  seed(remaining);
  fs.unlinkSync(files[0] ?? "");
  migrateReceipts(root);
  assert.ok(!fs.existsSync(remaining));
});

void test("revoke only a matching regular attempt after device renumbering", (t) => {
  const home = fs.mkdtempSync(join(tmpdir(), "revoke-"));
  t.after(() => fs.rmSync(home, { recursive: true }));
  const { root, path } = swapped(home);
  const tag = fs.readFileSync(root, "utf8");
  fs.unlinkSync(root);
  fs.renameSync(path, root);
  const files = seed(root);
  fs.writeFileSync(path, "foreign", { mode: 0o600 });
  assert.throws(() => migrateReceipts(root), pythonRegex("ambiguous"));
  assert.equal(fs.readFileSync(path, "utf8"), "foreign");
  fs.writeFileSync(path, tag);
  assert.throws(() => migrateReceipts(root), pythonRegex("ENOSYS"));
  assert.equal(fs.existsSync(path), false);
  assert.deepEqual(
    files.map((file) => fs.readFileSync(file, "utf8")),
    bodies,
  );
  for (const suffix of ["-journal", "-wal", "-shm"]) {
    const sidecar = root + suffix;
    fs.writeFileSync(sidecar, "foreign", { mode: 0o600 });
    assert.throws(() => migrateReceipts(root), pythonRegex("not a receipt store"));
    assert.equal(fs.readFileSync(sidecar, "utf8"), "foreign");
    fs.unlinkSync(sidecar);
  }
});

void test("invalid receipts name the file and preserve the legacy directory", (t) => {
  const home = fs.mkdtempSync(join(tmpdir(), "invalid-receipt-"));
  t.after(() => fs.rmSync(home, { recursive: true }));
  const root = join(home, ".idempotency");
  fs.mkdirSync(root, { mode: 0o700 });
  const [file] = seed(root);
  assert.ok(file !== undefined);
  for (const [body, mode] of [
    [Buffer.alloc(0), 0o600],
    [Buffer.from("{"), 0o600],
    [Buffer.from([0xff]), 0o600],
    [Buffer.from("\uFEFF" + bodies[0]), 0o600],
    [Buffer.from(bodies[0] ?? ""), 0o644],
  ] as const) {
    fs.writeFileSync(file, body);
    fs.chmodSync(file, mode);
    assert.throws(
      () => migrateReceipts(root),
      (error: Error) => error.message.includes(file),
    );
    assert.deepEqual(fs.readFileSync(file), body);
    assert.equal(fs.statSync(file).mode & 0o777, mode);
  }
});

void test("v1 preserves the first eligible tick, including negative timestamps", () => {
  for (const ms of [-1000, 0, 1798804800000]) {
    const ns = BigInt(ms) * 1000000n;
    assert.equal(writtenTick(ns - 1n), ms);
    assert.equal(writtenTick(ns), ms);
    assert.equal(writtenTick(ns + 1n), ms + 1);
  }
  assert.throws(() => writtenTick(1n << 80n));
});

void test("sweep uses the current retention and never drops a pending key", (t) => {
  const home = fs.mkdtempSync(join(tmpdir(), "sweep-"));
  t.after(() => fs.rmSync(home, { recursive: true }));
  const { root, path } = swapped(home);
  seed(path);
  const run = migrateReceipts(root);
  const clock = t.mock.method(Date, "now", () => 946684800123 + 86400000);
  const call = (days: number) =>
    run(root, "third", days, { fingerprint: "third", ledger: join(home, "ledger") }, () => ({
      result: { status: 0, stdout: "", stderr: "" },
      streams: [],
      files: [],
    }));
  function flags() {
    const db = new DatabaseSync(root);
    try {
      return db
        .prepare("SELECT finished FROM receipts WHERE name IN (?,?) ORDER BY finished")
        .all(...names)
        .map((row) => row.finished);
    } finally {
      db.close();
    }
  }
  call(1);
  assert.deepEqual(flags(), [0, 1]);
  clock.mock.mockImplementation(() => 946684800124 + 86400000);
  call(2);
  assert.deepEqual(flags(), [0, 1]);
  call(1);
  assert.deepEqual(flags(), [0]);
});

void test("the post-cut backend never defers a migration refusal or reruns a stored result", (t) => {
  const home = fs.mkdtempSync(join(tmpdir(), "post-cut-"));
  t.after(() => fs.rmSync(home, { recursive: true }));
  const root = join(home, ".idempotency");
  const ledger = join(home, "ledger.jsonl");
  fs.mkdirSync(root, { mode: 0o700 });
  const reservation = { fingerprint: "same", ledger };
  const never = () => assert.fail("unexpected mutation");
  const blocked = postCutReceipts(root, "key", 7, reservation, never);
  assert.ok(
    blocked &&
      "message" in blocked &&
      blocked.message.includes("keep the receipt directory intact"),
  );
  fs.rmdirSync(root);
  const result = { status: 0, stdout: "recorded", stderr: "" };
  const changed = { status: 1, stdout: "gate changed", stderr: "" };
  const invoke = () => ({ result, streams: [], files: [] });
  assert.deepEqual(postCutReceipts(root, "key", 7, reservation, invoke), { result });
  const replay = postCutReceipts(root, "key", 7, reservation, never, {
    revalidate: (previous) => {
      assert.deepEqual(previous, result);
      return changed;
    },
  });
  assert.deepEqual(replay, { result: changed });
  assert.deepEqual(postCutReceipts(root, "key", 7, reservation, never), { result });
});
