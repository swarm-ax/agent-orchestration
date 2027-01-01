import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  linkSync,
  lstatSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../tooling/process-timeout.fixture.ts";
import {
  assertReason,
  ARCHIVE,
  build,
  checkIntegrity,
  dbPath,
  expectOp,
  identity,
  jsonLine,
  manifest,
  mutate,
  ORDER,
  prepare,
  query,
  rejected,
  ROLLUP,
  sandbox,
  seed,
  sendBuild,
  SETTINGS,
  snapshot,
  USAGE,
} from "../../tooling/tests/projection-recovery-fixture.ts";
import { PRIVATE_UMASK, withHelper } from "../../tooling/tests/projection-recovery-wire.ts";
import { digest } from "../projection/sqlite.ts";
import { acquireLockDb } from "./locks.ts";

void test("replay preserves physical positions, large candidate bytes and usage counts", async (t) => {
  const box = sandbox(t);
  const first = '{"ref":"a","event":"select"}';
  writeFileSync(box.ledger, "\r\ninvalid\r" + first + "\n");
  const generation = await build(box);
  const usage = jsonLine({ event: "usage", run_key: "a", idempotency_key: "u" });
  const large = JSON.stringify({ ref: "a", data: "x".repeat(20000) });
  appendFileSync(box.ledger, usage + large + "\n");
  const result = await query(box, generation, { kind: "ref", key: "a" });
  assert.equal(result.scanned, 2);
  assert.equal(result.bytes, usage.length + large.length + 1);
  assert.deepEqual(result.rows, [
    { index: 0, start: 10, position: 2, bytes: Buffer.from(first).toString("base64") },
    {
      index: 0,
      start: 11 + first.length + usage.length,
      position: 4,
      bytes: Buffer.from(large).toString("base64"),
    },
  ]);
  const keys = await query(box, generation, {
    kind: "usage",
    keys: ["x", "a", "a"],
    identities: ["u", "z"],
  });
  assert.equal(keys.total, 1);
  assert.deepEqual(keys.recorded, ["a"]);
  assert.deepEqual(keys.identities, ["u"]);
  assert.equal(keys.bytes, 0);
});

void test("ordered split candidates retain original byte ranges and reject a false usage digest match", async (t) => {
  const box = sandbox(t);
  const rows = [
    { _ledger_order: 1, event: "select", ref: "a", repo: "r", trace_id: "t" },
    { _ledger_order: 2, event: "complete", ref: "a", repo: "s", role: "reviewer" },
    { _ledger_order: 3, event: "note", ref: "b", repo: "r", trace_id: "t" },
    { _ledger_order: 4, event: "complete", ref: "a", repo: "r" },
  ].map(jsonLine);
  writeFileSync(box.ledger, rows.join(""));
  writeFileSync(box.ledger + ORDER, "S");
  writeFileSync(
    box.ledger + USAGE,
    [
      { _ledger_order: 5, event: "usage", run_key: "first", idempotency_key: "u" },
      { _ledger_order: 6, event: "usage", run_key: "last", idempotency_key: "v" },
    ]
      .map(jsonLine)
      .join(""),
  );
  const generation = await build(box);
  const cases = [
    [{ kind: "raw", ref: "a" }, [0, 1, 3]],
    [{ kind: "attempt", ref: "a", role: "implementer" }, [0, 3]],
    [{ kind: "repo", ref: "a", repo: "r" }, [0, 3]],
    [{ kind: "trace", trace: "t" }, [0, 2]],
    [{ kind: "event", event: "complete" }, [1, 3]],
  ] as const;
  for (const [predicate, positions] of cases) {
    const result = await query(box, generation, predicate);
    assert.deepEqual(
      result.rows,
      positions.map((position) => ({
        index: 0,
        position,
        start: rows.slice(0, position).join("").length,
        bytes: Buffer.from((rows[position] ?? "").trimEnd()).toString("base64"),
      })),
    );
  }
  {
    using db = new DatabaseSync(dbPath(box, generation));
    const injected = db
      .prepare(
        "INSERT INTO usage_run_keys SELECT ?,segment,byte_start,byte_len FROM usage_run_keys",
      )
      .run(digest("absent"));
    assert.equal(injected.changes, 2);
  }
  const keys = await query(box, generation, {
    kind: "usage",
    keys: ["last", "absent", "first", "last"],
    identities: ["v", "missing", "u"],
  });
  assert.equal(keys.total, 2);
  assert.deepEqual(keys.recorded, ["last", "first"]);
  assert.deepEqual(keys.identities, ["v", "u"]);
});

void test("unterminated and replaced sources cannot serve stale identities", async (t) => {
  const box = sandbox(t);
  seed(box, "old");
  const original = await build(box);
  const unterminated = '{"idempotency_key":"new"}';
  appendFileSync(box.ledger, unterminated);
  await rejected(box, original, "scan", "Unterminated");
  assert.equal(
    readFileSync(box.ledger, "utf8"),
    jsonLine({ idempotency_key: "old" }) + unterminated,
  );
  writeFileSync(box.ledger, unterminated + "\n");
  await rejected(box, original, "rebuild");
  const revised = await build(box);
  assert.equal((await query(box, revised, identity("old"))).found, false);
  assert.equal((await query(box, revised, identity("new"))).found, true);
  writeFileSync(box.ledger, jsonLine({ idempotency_key: "two" }));
  await rejected(box, revised, "rebuild");
  const rewritten = await build(box);
  assert.equal((await query(box, rewritten, identity("two"))).found, true);
  renameSync(box.ledger, box.ledger + ".backup");
  seed(box, "six");
  appendFileSync(box.ledger, " ".repeat(65536) + "\n");
  await rejected(box, rewritten, "rebuild");
  const replaced = await build(box);
  assert.equal((await query(box, replaced, identity("two"))).found, false);
  assert.equal((await query(box, replaced, identity("six"))).found, true);
});

void test("helper rejects a changed or unavailable boot and a corrupt database", async (t) => {
  const box = sandbox(t);
  seed(box);
  const generation = await build(box);
  for (const [boot, op] of [
    ["next", "rebuild"],
    ["", "scan"],
  ] as const) {
    await withHelper(
      box,
      async (helper) => {
        prepare(helper, box, generation, identity("seed"));
        const reply = await expectOp(helper, op);
        if (!boot) assertReason(reply, "Boot identity unavailable");
      },
      { TEST_BOOT: boot },
    );
  }
  writeFileSync(dbPath(box, generation), "not a SQLite database".repeat(100));
  const reply = await rejected(box, generation, "rebuild");
  assert.equal(reply.code, 26);
  const replacement = await build(box);
  assert.equal((await query(box, replacement, identity("seed"))).found, true);
  checkIntegrity(dbPath(box, replacement));
});

void test("real stream lock contention times out and permanent lock damage stays intact", async (t) => {
  const box = sandbox(t);
  seed(box);
  const generation = await build(box);
  const path = box.ledger + ".lock.sqlite";
  const lock = acquireLockDb(path);
  try {
    await withHelper(box, async (helper) => {
      prepare(helper, box, generation, identity("seed"), undefined, 100);
      const reply = await expectOp(helper, "scan");
      if (reply.code === 0) assertReason(reply, "Index timeout");
      else {
        assert.equal(reply.code, 5);
        assert.equal(reply.busy, true);
      }
    });
  } finally {
    lock.release();
  }
  assert.equal((await query(box, generation, identity("seed"))).found, true);
  const damage = "damaged".repeat(200);
  writeFileSync(path, damage);
  await rejected(box, generation, "scan", "permanent lock database");
  assert.equal(readFileSync(path, "utf8"), damage);
  checkIntegrity(dbPath(box, generation));
});

void test("actual helper paths distinguish busy, non-corruption, and corruption errors", async (t) => {
  const box = sandbox(t);
  seed(box);
  const generation = await build(box);
  seed(box, "tail");
  for (const phase of ["setup", "commit", "integrity"]) {
    for (const code of [261, 262]) {
      await withHelper(
        box,
        async (helper) => {
          if (phase === "integrity") {
            helper.send({
              op: "build",
              generation: randomUUID().replaceAll("-", ""),
              settings: { ...SETTINGS, timeout: 250 },
            });
            await snapshot(helper, manifest(box));
          } else {
            prepare(helper, box, generation, identity("tail"), undefined, 250);
          }
          const response = await expectOp(helper, "scan");
          if (response.code === 0) assertReason(response, "Index timeout");
          else {
            assert.equal(response.code, code & 255);
            assert.equal(response.busy, true);
            assertReason(response, "injected");
          }
        },
        { TEST_PHASE: phase, TEST_ERROR: String(code) },
      );
    }
  }
  for (const code of [13, 10, 8, 42, 267]) {
    const phase = code === 267 ? "setup" : "replay";
    await withHelper(
      box,
      async (helper) => {
        prepare(helper, box, generation, identity("tail"));
        const result = await expectOp(helper, code === 267 ? "rebuild" : "scan");
        assert.equal(result.code, code & 255);
        assert.equal(result.busy, false);
      },
      { TEST_PHASE: phase, TEST_ERROR: String(code) },
    );
  }
  const tail = await query(box, generation, identity("tail"));
  assert.equal(tail.found, true);
  assert.equal(tail.scanned, 1, "failed replays must roll back");
  checkIntegrity(dbPath(box, generation));
});

void test("rotation reuses the same generation while rollup replacement rebuilds it", async (t) => {
  const box = sandbox(t);
  seed(box, "first");
  const generation = await build(box);
  renameSync(box.ledger, box.ledger + ARCHIVE);
  seed(box, "last");
  assert.equal((await query(box, generation, identity("first"), [ARCHIVE, ""])).found, true);
  rmSync(box.ledger + ARCHIVE);
  writeFileSync(box.ledger + ROLLUP, jsonLine({ idempotency_key: "replacement" }));
  await rejected(box, generation, "rebuild", undefined, [ROLLUP, ""]);
  const compacted = await build(box, [ROLLUP, ""]);
  assert.equal((await query(box, compacted, identity("first"), [ROLLUP, ""])).found, false);
  assert.equal((await query(box, compacted, identity("replacement"), [ROLLUP, ""])).found, true);
  writeFileSync(box.ledger + ROLLUP, "");
  await rejected(box, compacted, "rebuild", undefined, [ROLLUP, ""]);
  const truncated = await build(box, [ROLLUP, ""]);
  assert.equal((await query(box, truncated, identity("replacement"), [ROLLUP, ""])).found, false);
  assert.equal((await query(box, truncated, identity("last"), [ROLLUP, ""])).found, true);
});

void test("helper declines invalid UTF-8 and a source with multiple hard links", async (t) => {
  const box = sandbox(t);
  seed(box);
  const generation = await build(box);
  const alias = box.ledger + ".hardlink";
  linkSync(box.ledger, alias);
  await rejected(box, generation, "scan", "Source changed");
  rmSync(alias);
  // Linking changes ctime, invalidating the old manifest even after the alias is removed.
  const fresh = await build(box);
  appendFileSync(box.ledger, Buffer.from([0xff, 0x0a]));
  const bytes = readFileSync(box.ledger);
  await rejected(box, fresh, "scan", "UTF-8");
  assert.deepEqual(readFileSync(box.ledger), bytes);
});

void test("segment and metadata drift and missing database require a new generation", async (t) => {
  const box = sandbox(t);
  seed(box);
  let generation = await build(box);
  for (const sql of [
    "DELETE FROM segments",
    "UPDATE meta SET boot_kind='old'",
    "UPDATE meta SET ledger='wrong'",
  ]) {
    mutate(dbPath(box, generation), sql);
    await rejected(box, generation, "rebuild");
    generation = await build(box);
    assert.equal((await query(box, generation, identity("seed"))).found, true);
  }
  rmSync(dbPath(box, generation));
  await rejected(box, generation, "rebuild");
  assert.equal(existsSync(dbPath(box, generation)), false);
  generation = await build(box);
  assert.equal((await query(box, generation, identity("seed"))).found, true);
});

void test("a row beyond one MiB keeps its byte offset and position after an order reset", async (t) => {
  const box = sandbox(t);
  const row = '{"ref":"tail"}';
  writeFileSync(box.ledger, (" ".repeat(65535) + "\n").repeat(16) + row + "\n");
  writeFileSync(box.ledger + ORDER, "SS");
  seed(box);
  const generation = await build(box);
  const expected = [
    { index: 0, start: 1048576, position: 16, bytes: Buffer.from(row).toString("base64") },
  ];
  const ref = { kind: "ref", key: "tail" };
  assert.deepEqual((await query(box, generation, ref)).rows, expected);
  writeFileSync(box.ledger + ORDER, "S");
  await rejected(box, generation, "rebuild");
  const replacement = await build(box);
  assert.equal((await query(box, replacement, identity("seed"))).found, true);
  assert.deepEqual((await query(box, replacement, ref)).rows, expected);
});

void test("a crashed initializer leaves a recoverable lock inode but a missing guard is permanent damage", async (t) => {
  const box = sandbox(t);
  const path = box.ledger + ".rebuild.lock.sqlite";
  const source = `
    import { openProjection } from ${JSON.stringify(new URL("../projection/sqlite.ts", import.meta.url).href)};
    const db = openProjection(process.argv[1], { journalMode: "delete" });
    db.exec("PRAGMA user_version=0; BEGIN IMMEDIATE");
    process.kill(process.pid, "SIGKILL");
  `;
  const result = spawnSync(process.execPath, [PRIVATE_UMASK, "-e", source, path], {
    timeout: PROCESS_HANG_TIMEOUT_MS,
    killSignal: "SIGKILL",
    encoding: "utf8",
  });
  assert.ifError(result.error);
  assert.equal(result.signal, "SIGKILL", result.stderr);
  const inode = lstatSync(path);
  assert.ok(inode.size > 0);
  seed(box);
  await build(box);
  assert.equal(lstatSync(path).ino, inode.ino);
  {
    using db = new DatabaseSync(path);
    assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, 1);
    db.exec("DROP TABLE guard");
  }
  await withHelper(box, async (helper) => {
    sendBuild(helper, randomUUID().replaceAll("-", ""));
    const reply = await expectOp(helper, "scan");
    assertReason(reply, "permanent lock database");
  });
});

for (const change of ["order replacement", "decision overflow"]) {
  void test(`${change} during build validation reports retry and releases stream locks`, async (t) => {
    const box = sandbox(t);
    seed(box);
    writeFileSync(box.ledger + ORDER, "SS");
    const overflows = change === "decision overflow" ? 2 : 1;
    for (let attempt = 1; attempt <= overflows; attempt++) {
      const generation = randomUUID().replaceAll("-", "");
      await withHelper(
        box,
        async (helper) => {
          sendBuild(helper, generation);
          await snapshot(helper, manifest(box));
          assert.equal((await expectOp(helper, "pause")).name, "closed");
          if (change === "order replacement") writeFileSync(box.ledger + ORDER, "S");
          else seed(box, "x".repeat(65536) + attempt);
          helper.send({ op: "resume" });
          await expectOp(helper, "lock");
          helper.send({ op: "validate", files: manifest(box) });
          assertReason(await expectOp(helper, "retry"), "Source changed during build");
        },
        { TEST_PHASE: "closed" },
      );
    }
    const recovered = await build(box);
    assert.equal((await query(box, recovered, identity("seed"))).found, true);
    if (change === "decision overflow") {
      assert.equal((await query(box, recovered, identity("x".repeat(65536) + "2"))).found, true);
    }
  });
}
