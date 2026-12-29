import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { DaemonLedgerSessions, handleLedgerRpc } from "./daemon-ledger-rpc.ts";
import { build, update } from "./index-store/generation.ts";
import { deadline } from "./index-store/locks.ts";
import { digest, openProjection } from "./projection/sqlite.ts";

type Boot = { kind: string; value: string };
type FileStamp = { suffix: string; dev: string; ino: string; size: number; stamp: string };

const TEST_BOOT: Boot = { kind: "linux", value: "12345678-1234-1234-1234-123456789abc" };

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function fileStamp(path: string, suffix: string): FileStamp {
  const s = lstatSync(path, { bigint: true });
  return {
    suffix,
    dev: String(s.dev),
    ino: String(s.ino),
    size: Number(s.size),
    stamp: `${s.mtimeNs}:${s.ctimeNs}`,
  };
}

function setupFixture(
  t: TestContext,
  initial: string,
  opts: { gen?: string; boot?: Boot; mode?: number } = {},
) {
  const root = mkdtempSync(join(tmpdir(), "ao-ledger-rpc-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ledger = join(root, "ledger.jsonl");
  const cacheHome = join(root, "cache");
  const gen = opts.gen ?? "a".repeat(32);
  const boot = opts.boot ?? TEST_BOOT;
  const cacheDir = join(cacheHome, "agent-orchestration", "ledger", sha256(ledger), "v1");
  mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
  for (const part of [
    cacheHome,
    join(cacheHome, "agent-orchestration"),
    join(cacheHome, "agent-orchestration", "ledger"),
    join(cacheHome, "agent-orchestration", "ledger", sha256(ledger)),
    cacheDir,
  ])
    chmodSync(part, opts.mode ?? 0o700);
  writeFileSync(ledger, initial);
  const dbPath = join(cacheDir, `${gen}.sqlite`);
  const files = [fileStamp(ledger, "")];
  build(
    {
      ledger,
      path: dbPath,
      generation: gen,
      boot,
      limit: deadline({ timeout: 5000, min: 50, max: 500 }),
      phase: () => {},
    },
    files,
  );
  chmodSync(dbPath, 0o600);
  const pointer = join(cacheDir, "current");
  writeFileSync(pointer, JSON.stringify({ schema: 1, generation: gen, boot }), { mode: 0o600 });
  return { root, ledger, cacheHome, cacheDir, dbPath, pointer, gen, boot, files };
}

function rpc(
  sessions: DaemonLedgerSessions,
  method: string,
  params?: unknown,
  env: NodeJS.ProcessEnv = {},
  id: unknown = 1,
): Record<string, unknown> {
  const raw = handleLedgerRpc(sessions, { jsonrpc: "2.0", id, method, params }, env);
  assert.ok(raw !== undefined && raw !== "");
  const parsed = JSON.parse(raw) as Record<string, unknown>;
  assert.equal(parsed.jsonrpc, "2.0");
  assert.equal(parsed.id, id);
  return parsed;
}
function resultOf(reply: Record<string, unknown>): Record<string, unknown> {
  assert.ok(typeof reply.result === "object" && reply.result !== null);
  return reply.result as Record<string, unknown>;
}
function errorCode(reply: Record<string, unknown>): unknown {
  assert.ok(typeof reply.error === "object" && reply.error !== null);
  return (reply.error as { code: unknown }).code;
}

void test("ref and usage lookups reuse persistent handle with zero wal/shm writes", (t) => {
  const content =
    '{"event":"select","ref":"./alpha","idempotency_key":"k1"}\n' +
    '{"event":"usage","run_key":"run-1","idempotency_key":"u1"}\n' +
    '{"event":"complete","ref":"alpha"}\n' +
    '{"event":"note","ref":null}\n';
  const fx = setupFixture(t, content);
  const sessions = new DaemonLedgerSessions({
    env: { XDG_CACHE_HOME: fx.cacheHome },
    boot: () => fx.boot,
  });
  t.after(() => sessions.close());

  const r1 = resultOf(
    rpc(
      sessions,
      "daemon.ledger.ref",
      { ledger: fx.ledger, key: "alpha", cache_dir: fx.cacheDir },
      { XDG_CACHE_HOME: fx.cacheHome },
    ),
  );
  assert.equal(r1.status, "ok");
  assert.equal(r1.scanned, 0);
  assert.equal(r1.bytes, 0);
  assert.equal(r1.total, 1);
  const rows = r1.rows as { bytes: string; position: number }[];
  assert.deepEqual(
    rows.map((r) => [
      r.position,
      JSON.parse(Buffer.from(r.bytes, "base64").toString("utf8")) as unknown,
    ]),
    [
      [0, { event: "select", ref: "./alpha", idempotency_key: "k1" }],
      [2, { event: "complete", ref: "alpha" }],
    ],
  );
  assert.equal(sessions.size, 1);
  assert.equal(existsSync(fx.dbPath + "-wal"), false);
  assert.equal(existsSync(fx.dbPath + "-shm"), false);

  const nullRef = resultOf(
    rpc(sessions, "daemon.ledger.ref", {
      ledger: fx.ledger,
      key: null,
      cache_dir: fx.cacheDir,
    }),
  );
  assert.equal((nullRef.rows as unknown[]).length, 1);

  const u = resultOf(
    rpc(sessions, "daemon.ledger.usage", {
      ledger: fx.ledger,
      keys: ["miss", "run-1", "run-1"],
      identities: ["u1", "k1", "nope"],
      cache_dir: fx.cacheDir,
    }),
  );
  assert.equal(u.status, "ok");
  assert.deepEqual(u.recorded, ["run-1"]);
  assert.deepEqual(u.identities, ["u1", "k1"]);
  assert.equal(u.total, 1);

  // Inject digest collision to verify exact run_key check.
  const db = openProjection(fx.dbPath);
  db.prepare(
    "INSERT INTO usage_run_keys SELECT ?,segment,byte_start,byte_len FROM usage_run_keys",
  ).run(digest("collision-miss"));
  db.close();
  const u2 = resultOf(
    rpc(sessions, "daemon.ledger.usage", {
      ledger: fx.ledger,
      keys: ["collision-miss", "run-1"],
      cache_dir: fx.cacheDir,
    }),
  );
  assert.deepEqual(u2.recorded, ["run-1"]);
});

void test("tail replay merges appended decision and usage rows until gap exceeds budget", (t) => {
  const fx = setupFixture(t, '{"event":"select","ref":"a"}\n');
  const sessions = new DaemonLedgerSessions({
    env: { XDG_CACHE_HOME: fx.cacheHome },
    boot: () => fx.boot,
  });
  t.after(() => sessions.close());

  appendFileSync(
    fx.ledger,
    '{"event":"usage","run_key":"tail-run","idempotency_key":"tail-id"}\r\n' +
      '{"event":"complete","ref":"a"}\n' +
      "\n",
  );
  const r = resultOf(
    rpc(sessions, "daemon.ledger.ref", {
      ledger: fx.ledger,
      key: "a",
      cache_dir: fx.cacheDir,
    }),
  );
  assert.equal(r.status, "ok");
  assert.equal(r.scanned, 3);
  assert.equal(r.total, 1);
  assert.deepEqual(
    (r.rows as { position: number }[]).map((row) => row.position),
    [0, 2],
  );
  const u = resultOf(
    rpc(sessions, "daemon.ledger.usage", {
      ledger: fx.ledger,
      keys: ["tail-run", "other"],
      identities: ["tail-id", "other"],
      cache_dir: fx.cacheDir,
    }),
  );
  assert.deepEqual(u.recorded, ["tail-run"]);
  assert.deepEqual(u.identities, ["tail-id"]);

  appendFileSync(fx.ledger, '{"event":"note","ref":"a"}');
  const unterm = resultOf(
    rpc(sessions, "daemon.ledger.ref", {
      ledger: fx.ledger,
      key: "a",
      cache_dir: fx.cacheDir,
    }),
  );
  assert.equal(unterm.status, "fallback");
  assert.equal(unterm.reason, "unterminated");

  appendFileSync(fx.ledger, "\n" + " ".repeat(65_536) + "\n");
  const over = resultOf(
    rpc(sessions, "daemon.ledger.ref", {
      ledger: fx.ledger,
      key: "a",
      cache_dir: fx.cacheDir,
    }),
  );
  assert.equal(over.status, "fallback");
  assert.equal(over.reason, "stale");
});

void test("respects AO_LEDGER_INDEX=0, AO_NO_DAEMON=1, and validates params strictly", (t) => {
  const fx = setupFixture(t, '{"event":"select","ref":"a"}\n');
  for (const env of [{ AO_LEDGER_INDEX: "0" }, { AO_NO_DAEMON: "1" }]) {
    const sessions = new DaemonLedgerSessions({
      env: { XDG_CACHE_HOME: fx.cacheHome, ...env },
      boot: () => fx.boot,
    });
    const res = rpc(sessions, "daemon.ledger.ref", {
      ledger: fx.ledger,
      key: "a",
      cache_dir: fx.cacheDir,
    });
    assert.deepEqual(res.result, { status: "disabled", reason: "disabled" });
    assert.equal(sessions.size, 0);
  }

  const sessions = new DaemonLedgerSessions({
    env: { XDG_CACHE_HOME: fx.cacheHome },
    boot: () => fx.boot,
  });
  t.after(() => sessions.close());
  for (const bad of [
    { ledger: "relative/ledger.jsonl", key: "a" },
    { ledger: "/tmp/../etc/passwd", key: "a" },
    { ledger: fx.ledger + "\0x", key: "a" },
    { ledger: fx.ledger, key: "x".repeat(513) },
    { ledger: fx.ledger, key: "a", extra: 1 },
    { ledger: fx.ledger, key: "a", cache_dir: fx.root + "/agent-orchestration/ledger/wrong/v1" },
    {
      ledger: fx.ledger,
      key: "a",
      files: [{ suffix: "../x", dev: "1", ino: "1", size: 1, stamp: "1:1" }],
    },
  ]) {
    assert.equal(errorCode(rpc(sessions, "daemon.ledger.ref", bad)), -32602, JSON.stringify(bad));
  }
  assert.equal(
    errorCode(
      rpc(sessions, "daemon.ledger.usage", {
        ledger: fx.ledger,
        keys: Array.from({ length: 1025 }, () => "k"),
      }),
    ),
    -32602,
  );
  const badId = JSON.parse(
    handleLedgerRpc(sessions, {
      jsonrpc: "2.0",
      id: {},
      method: "daemon.ledger.close",
    }) ?? "{}",
  ) as Record<string, unknown>;
  assert.equal(errorCode(badId), -32600);
  assert.equal(handleLedgerRpc(sessions, { jsonrpc: "2.0", method: "daemon.ledger.close" }), "");
});

void test("bounds session count via LRU eviction, idle TTL, and clean close", (t) => {
  const f1 = setupFixture(t, '{"event":"select","ref":"1"}\n');
  const f2 = setupFixture(t, '{"event":"select","ref":"2"}\n');
  const f3 = setupFixture(t, '{"event":"select","ref":"3"}\n');
  const sessions = new DaemonLedgerSessions({ maxSessions: 2, boot: () => TEST_BOOT });
  t.after(() => sessions.close());

  for (const fx of [f1, f2])
    assert.equal(
      resultOf(
        rpc(sessions, "daemon.ledger.ref", { ledger: fx.ledger, key: "1", cache_dir: fx.cacheDir }),
      ).status,
      "ok",
    );
  assert.equal(sessions.size, 2);
  // Touch f1 so f2 becomes least recently used.
  rpc(sessions, "daemon.ledger.ref", { ledger: f1.ledger, key: "1", cache_dir: f1.cacheDir });
  rpc(sessions, "daemon.ledger.ref", { ledger: f3.ledger, key: "3", cache_dir: f3.cacheDir });
  assert.equal(sessions.size, 2);
  assert.deepEqual(rpc(sessions, "daemon.ledger.close", { ledger: f2.ledger }).result, {
    ok: true,
    closed: 0,
  });
  assert.deepEqual(rpc(sessions, "daemon.ledger.close").result, { ok: true, closed: 2 });
  assert.equal(sessions.size, 0);
});

void test("fails open on wrong boot, unsafe cache permissions, corruption, and active WAL", (t) => {
  const fx = setupFixture(t, '{"event":"select","ref":"a"}\n');
  const wrongBoot = new DaemonLedgerSessions({ boot: () => ({ kind: "linux", value: "other" }) });
  t.after(() => wrongBoot.close());
  assert.deepEqual(
    rpc(wrongBoot, "daemon.ledger.ref", { ledger: fx.ledger, key: "a", cache_dir: fx.cacheDir })
      .result,
    { status: "fallback", reason: "boot_mismatch" },
  );

  const sessions = new DaemonLedgerSessions({ boot: () => fx.boot });
  t.after(() => sessions.close());
  chmodSync(fx.cacheDir, 0o755);
  assert.deepEqual(
    rpc(sessions, "daemon.ledger.ref", { ledger: fx.ledger, key: "a", cache_dir: fx.cacheDir })
      .result,
    { status: "fallback", reason: "unsafe_cache" },
  );
  chmodSync(fx.cacheDir, 0o700);

  writeFileSync(fx.dbPath + "-wal", "x");
  assert.deepEqual(
    rpc(sessions, "daemon.ledger.ref", { ledger: fx.ledger, key: "a", cache_dir: fx.cacheDir })
      .result,
    { status: "fallback", reason: "wal_active" },
  );
  rmSync(fx.dbPath + "-wal");

  writeFileSync(fx.dbPath, "corrupt sqlite bytes");
  assert.deepEqual(
    resultOf(
      rpc(sessions, "daemon.ledger.ref", { ledger: fx.ledger, key: "a", cache_dir: fx.cacheDir }),
    ),
    { status: "fallback", reason: "corrupt" },
  );
});

void test("rejects checkpoint race across loadState and exec instead of mixing states", (t) => {
  const fx = setupFixture(t, '{"event":"select","ref":"a"}\n');
  appendFileSync(fx.ledger, '{"event":"complete","ref":"a"}\n');
  const updatedFiles = [fileStamp(fx.ledger, "")];
  let fired = false;
  const checkpoint = (dbPath: string) => {
    const db = openProjection(dbPath);
    try {
      update(
        db,
        {
          ledger: fx.ledger,
          path: dbPath,
          generation: fx.gen,
          boot: fx.boot,
          limit: deadline({ timeout: 5000, min: 50, max: 500 }),
          phase: () => {},
        },
        updatedFiles,
      );
      db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
    } finally {
      db.close();
    }
  };
  const sessions = new DaemonLedgerSessions({
    boot: () => fx.boot,
    onPhase: (phase, dbPath) => {
      if (phase === "after_load" && !fired) {
        fired = true;
        checkpoint(dbPath);
      }
    },
  });
  t.after(() => sessions.close());

  const first = resultOf(
    rpc(sessions, "daemon.ledger.ref", { ledger: fx.ledger, key: "a", cache_dir: fx.cacheDir }),
  );
  assert.equal(fired, true);
  assert.deepEqual(first, { status: "fallback", reason: "stale" });
  assert.equal(sessions.size, 0);

  const second = resultOf(
    rpc(sessions, "daemon.ledger.ref", { ledger: fx.ledger, key: "a", cache_dir: fx.cacheDir }),
  );
  assert.equal(second.status, "ok");
  assert.deepEqual(
    (second.rows as { position: number }[]).map((row) => row.position),
    [0, 1],
  );
});

void test("rejects stale client manifest after atomic replacement and client boot override", (t) => {
  const fx = setupFixture(t, '{"event":"select","ref":"a"}\n');
  const oldFiles = fx.files;
  const mismatch = new DaemonLedgerSessions({ boot: () => ({ kind: "linux", value: "new-boot" }) });
  t.after(() => mismatch.close());
  assert.deepEqual(
    resultOf(
      rpc(mismatch, "daemon.ledger.ref", {
        ledger: fx.ledger,
        key: "a",
        cache_dir: fx.cacheDir,
        boot: fx.boot,
      }),
    ),
    { status: "fallback", reason: "boot_mismatch" },
  );
  assert.equal(mismatch.size, 0);

  const sameHost = new DaemonLedgerSessions({ boot: () => fx.boot });
  t.after(() => sameHost.close());
  assert.deepEqual(
    resultOf(
      rpc(sameHost, "daemon.ledger.ref", {
        ledger: fx.ledger,
        key: "a",
        cache_dir: fx.cacheDir,
        boot: { kind: "linux", value: "other-boot" },
      }),
    ),
    { status: "fallback", reason: "boot_mismatch" },
  );

  writeFileSync(fx.ledger + ".tmp", '{"event":"select","ref":"target"}\n');
  renameSync(fx.ledger + ".tmp", fx.ledger);
  assert.deepEqual(
    resultOf(
      rpc(sameHost, "daemon.ledger.ref", {
        ledger: fx.ledger,
        key: "target",
        cache_dir: fx.cacheDir,
        files: oldFiles,
      }),
    ),
    { status: "fallback", reason: "stale" },
  );
});

void test("falls back on invalid UTF-8 and invalid JSON in tail replay", (t) => {
  const fx = setupFixture(t, '{"event":"select","ref":"a"}\n');
  const sessions = new DaemonLedgerSessions({ boot: () => fx.boot });
  t.after(() => sessions.close());

  appendFileSync(
    fx.ledger,
    Buffer.concat([
      Buffer.from('{"event":"usage","run_key":"bad'),
      Buffer.from([0xff]),
      Buffer.from('"}\n'),
    ]),
  );
  assert.deepEqual(
    resultOf(
      rpc(sessions, "daemon.ledger.usage", {
        ledger: fx.ledger,
        keys: ["bad\ufffd"],
        cache_dir: fx.cacheDir,
      }),
    ),
    { status: "fallback", reason: "corrupt" },
  );

  const fx2 = setupFixture(t, '{"event":"select","ref":"a"}\n');
  appendFileSync(fx2.ledger, "not valid json\n");
  assert.deepEqual(
    resultOf(
      rpc(sessions, "daemon.ledger.ref", { ledger: fx2.ledger, key: "a", cache_dir: fx2.cacheDir }),
    ),
    { status: "fallback", reason: "corrupt" },
  );
});

void test("rejects invalid manifest fields with -32602 and enforces LIMIT 16385", (t) => {
  const fx = setupFixture(t, '{"event":"select","ref":"a"}\n');
  const sessions = new DaemonLedgerSessions({ boot: () => fx.boot });
  t.after(() => sessions.close());
  for (const file of [
    { suffix: "", dev: "1", ino: "1", size: -1, stamp: "1:1" },
    { suffix: "", dev: "1", ino: "1", size: 1, stamp: "1:1\0x" },
    { suffix: "", dev: "1\0", ino: "1", size: 1, stamp: "1:1" },
    { suffix: "", dev: "1", ino: "1\0", size: 1, stamp: "1:1" },
  ]) {
    assert.equal(
      errorCode(
        rpc(sessions, "daemon.ledger.ref", {
          ledger: fx.ledger,
          key: "a",
          cache_dir: fx.cacheDir,
          files: [file],
        }),
      ),
      -32602,
      JSON.stringify(file),
    );
  }
  assert.equal(sessions.size, 0);

  const flood = setupFixture(t, '{"event":"select","ref":"flood"}\n'.repeat(16_385));
  assert.deepEqual(
    resultOf(
      rpc(sessions, "daemon.ledger.ref", {
        ledger: flood.ledger,
        key: "flood",
        cache_dir: flood.cacheDir,
      }),
    ),
    { status: "fallback", reason: "too_many_candidates" },
  );
});

void test("detects numbered archive and rollup segments added during or before query", (t) => {
  const fx = setupFixture(t, '{"event":"select","ref":"a"}\n');
  let added = false;
  const sessions = new DaemonLedgerSessions({
    boot: () => fx.boot,
    onPhase: (phase) => {
      if (phase === "after_exec" && !added) {
        added = true;
        writeFileSync(
          fx.ledger + ".archive-0000000000000001",
          '{"event":"select","ref":"target"}\n',
        );
      }
    },
  });
  t.after(() => sessions.close());

  const during = resultOf(
    rpc(sessions, "daemon.ledger.ref", {
      ledger: fx.ledger,
      key: "target",
      cache_dir: fx.cacheDir,
      files: fx.files,
    }),
  );
  assert.equal(added, true);
  assert.deepEqual(during, { status: "fallback", reason: "stale" });

  const before = resultOf(
    rpc(sessions, "daemon.ledger.ref", {
      ledger: fx.ledger,
      key: "target",
      cache_dir: fx.cacheDir,
      files: fx.files,
    }),
  );
  assert.deepEqual(before, { status: "fallback", reason: "stale" });

  rmSync(fx.ledger + ".archive-0000000000000001");
  writeFileSync(fx.ledger + ".rollup-0000000000000001", '{"event":"select","ref":"target"}\n');
  assert.deepEqual(
    resultOf(
      rpc(sessions, "daemon.ledger.ref", {
        ledger: fx.ledger,
        key: "target",
        cache_dir: fx.cacheDir,
        files: fx.files,
      }),
    ),
    { status: "fallback", reason: "stale" },
  );
});
