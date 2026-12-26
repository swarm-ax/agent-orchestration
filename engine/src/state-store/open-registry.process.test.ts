// Regression tests for #2067 round 2 F1 (data-loss class): no raw POSIX fd open/close on
// db, -wal, -shm or -journal while a DatabaseSync connection on that file is open in this process.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs, {
  chmodSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { Worker } from "node:worker_threads";

import {
  LINEAGE_ACTIONS,
  openExistingStore,
  openOrCreateLineageStore,
  openSafeLineageReader,
  openStateReader,
  openStateStore,
  STATE_STORE_SCHEMA_DDL,
  validateSnapshotFiles,
} from "./entry.ts";
import { openStateSnapshot } from "./snapshot.ts";

const ROOT = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "ao-r2-reg-")));
after(() => rmSync(ROOT, { recursive: true, force: true }));

const STORE_ENTRY = new URL("./entry.ts", import.meta.url).href;

const COMPETING_B = `
  import { openOrCreateLineageStore } from ${JSON.stringify(STORE_ENTRY)};
  const [target, mode] = process.argv.slice(1);
  const busyTimeoutMs = mode === "short" ? 80 : 1500;
  const opened = openOrCreateLineageStore(target, { nowMs: 2, busyTimeoutMs });
  if (opened.kind !== "ok") {
    process.stdout.write(JSON.stringify({ phase: "open", kind: opened.kind, reason: opened.reason }));
    process.exit(0);
  }
  try {
    opened.store.tx((db) => {
      db.prepare("INSERT INTO rollup_cursors(stream_name, last_seq, updated_at_ms) VALUES ('b_row', 9, 2)").run();
    });
    process.stdout.write(JSON.stringify({ phase: "tx", kind: "ok" }));
  } catch (err) {
    process.stdout.write(JSON.stringify({ phase: "tx", kind: "locked", errcode: err?.errcode }));
  } finally {
    opened.store.close();
  }
`;

function runB(target: string, mode: "short" | "commit") {
  const res = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", COMPETING_B, target, mode],
    {
      encoding: "utf8",
      timeout: 15_000,
    },
  );
  assert.equal(res.status, 0, res.stderr);
  return JSON.parse(res.stdout) as {
    phase: string;
    kind: string;
    reason?: string;
    errcode?: number;
  };
}

void test(
  "2067-r2 F1 (data-loss): nested reader, validator, writer, and snapshot inside tx never drop POSIX locks",
  { timeout: 30_000 },
  () => {
    for (const variant of [
      "nested-reader",
      "nested-validator",
      "nested-writer",
      "nested-snapshot",
    ] as const) {
      const dbPath = join(ROOT, `ab-${variant}.db`);
      const opened = openOrCreateLineageStore(dbPath, { nowMs: 1 });
      assert.equal(opened.kind, "ok", variant);
      const { store } = opened;
      let bDuringTx: ReturnType<typeof runB> | undefined;
      try {
        store.tx((db) => {
          db.prepare(
            "INSERT INTO rollup_cursors(stream_name, last_seq, updated_at_ms) VALUES ('a1', 1, 1)",
          ).run();
          if (variant === "nested-reader") {
            const nested = openSafeLineageReader(dbPath);
            assert.deepEqual(nested, {
              kind: "error",
              reason: "state-store-locked",
              cause: "the state store is locked",
              action: LINEAGE_ACTIONS.locked,
            });
          } else if (variant === "nested-validator") {
            assert.equal(validateSnapshotFiles(dbPath), "busy");
          } else if (variant === "nested-writer") {
            const nested = openOrCreateLineageStore(dbPath, { nowMs: 3 });
            assert.deepEqual(nested, {
              kind: "error",
              reason: "state-store-locked",
              cause: "the state store is locked",
              action: LINEAGE_ACTIONS.locked,
            });
          } else {
            assert.throws(
              () => openStateSnapshot(dbPath),
              (err: unknown) => err instanceof Error && err.message.includes("already open"),
            );
          }
          // Competing process B MUST see SQLITE_BUSY while A holds store.tx().
          bDuringTx = runB(dbPath, "short");
          db.prepare(
            "INSERT INTO rollup_cursors(stream_name, last_seq, updated_at_ms) VALUES ('a2', 2, 1)",
          ).run();
        });
      } finally {
        store.close();
      }
      assert.ok(
        bDuringTx !== undefined && bDuringTx.kind !== "ok",
        `${variant}: B bypassed lock: ${JSON.stringify(bDuringTx)}`,
      );

      // After A commits and closes, B commits cleanly and all three rows survive.
      const bAfter = runB(dbPath, "commit");
      assert.deepEqual(bAfter, { phase: "tx", kind: "ok" }, variant);

      const verify = openSafeLineageReader(dbPath);
      assert.equal(verify.kind, "ok", variant);
      try {
        const names = (
          verify.store.db
            .prepare("SELECT stream_name FROM rollup_cursors ORDER BY stream_name")
            .all() as {
            stream_name: string;
          }[]
        ).map((r) => r.stream_name);
        assert.deepEqual(names, ["a1", "a2", "b_row"], variant);
      } finally {
        verify.store.close();
      }
    }
  },
);

void test(
  "2067-r2 F1 (two-process): second process holds open tx while beforeWrite runs in first; committed row survives",
  { timeout: 20_000 },
  async () => {
    const dbPath = join(ROOT, "before-write-vs-p2.db");
    const releasePath = join(ROOT, "p2-release");
    const init = openOrCreateLineageStore(dbPath, { nowMs: 1 });
    assert.equal(init.kind, "ok");
    init.store.close();

    const p2Script = `
      import { existsSync } from "node:fs";
      import { openOrCreateLineageStore } from ${JSON.stringify(STORE_ENTRY)};
      const [target, rel] = process.argv.slice(1);
      const op = openOrCreateLineageStore(target, { nowMs: 2, busyTimeoutMs: 2000 });
      if (op.kind !== "ok") { console.error("P2_OPEN", JSON.stringify(op)); process.exit(1); }
      try {
        op.store.tx((db) => {
          db.prepare("INSERT INTO rollup_cursors(stream_name, last_seq, updated_at_ms) VALUES ('p2_held_row', 42, 2)").run();
          process.stdout.write("P2_LOCKED\\n");
          const sab = new Int32Array(new SharedArrayBuffer(4));
          const end = Date.now() + 5000;
          while (!existsSync(rel) && Date.now() < end) Atomics.wait(sab, 0, 0, 5);
        });
      } finally {
        op.store.close();
      }
    `;
    const p1Script = `
      import { openStateStore } from ${JSON.stringify(STORE_ENTRY)};
      const [target] = process.argv.slice(1);
      let calls = 0;
      const store = openStateStore(target, {
        nowMs: 3,
        busyTimeoutMs: 3000,
        beforeWrite: () => {
          calls++;
          if (calls === 1) process.stdout.write("BEFORE_WRITE_1\\n");
        },
      });
      try {
        store.tx((db) => {
          db.prepare("INSERT INTO rollup_cursors(stream_name, last_seq, updated_at_ms) VALUES ('p1_after_row', 43, 3)").run();
        });
      } finally {
        store.close();
      }
      process.stdout.write("P1_DONE:" + calls + "\\n");
    `;

    const waitLine = (proc: ReturnType<typeof spawn>, marker: string, label: string) =>
      new Promise<void>((resolve, reject) => {
        const ac = new AbortController();
        const sig = AbortSignal.any([ac.signal, AbortSignal.timeout(8000)]);
        sig.addEventListener("abort", () => {
          if (!ac.signal.aborted) reject(new Error(`${label}: timed out waiting for ${marker}`));
        });
        proc.stdout?.on("data", (d: Buffer) => {
          if (d.toString("utf8").includes(marker)) {
            ac.abort();
            resolve();
          }
        });
        proc.once("exit", (code) => {
          ac.abort();
          reject(new Error(`${label} exited early (${String(code)})`));
        });
      });

    const p2 = spawn(
      process.execPath,
      ["--input-type=module", "-e", p2Script, dbPath, releasePath],
      {
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let p2Err = "";
    p2.stderr.on("data", (d: Buffer) => {
      p2Err += d.toString("utf8");
    });
    let p1: ReturnType<typeof spawn> | undefined;
    let [p1Out, p1Err] = ["", ""];
    try {
      await waitLine(p2, "P2_LOCKED", "P2");
      p1 = spawn(process.execPath, ["--input-type=module", "-e", p1Script, dbPath], {
        stdio: ["ignore", "pipe", "pipe"],
      });
      p1.stdout?.on("data", (d: Buffer) => {
        p1Out += d.toString("utf8");
      });
      p1.stderr?.on("data", (d: Buffer) => {
        p1Err += d.toString("utf8");
      });
      await waitLine(p1, "BEFORE_WRITE_1", "P1");
      // P1 ran beforeWrite while P2 held the open tx; P1 must remain blocked until P2 commits.
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(p1.exitCode, null, `P1 finished while P2 still held tx: ${p1Out} ${p1Err}`);
      writeFileSync(releasePath, "go\n");
      const [c2, c1] = await Promise.all([
        new Promise<number | null>((r) => p2.on("close", r)),
        new Promise<number | null>((r) => p1?.on("close", r)),
      ]);
      assert.equal(c2, 0, p2Err);
      assert.equal(c1, 0, p1Err);
      assert.ok(p1Out.includes("P1_DONE:2"), p1Out);
    } finally {
      writeFileSync(releasePath, "go\n");
      if (p2.exitCode === null) p2.kill("SIGTERM");
      if (p1 !== undefined && p1.exitCode === null) p1.kill("SIGTERM");
    }

    const verify = openSafeLineageReader(dbPath);
    assert.equal(verify.kind, "ok");
    try {
      const names = (
        verify.store.db
          .prepare("SELECT stream_name FROM rollup_cursors ORDER BY stream_name")
          .all() as {
          stream_name: string;
        }[]
      ).map((r) => r.stream_name);
      assert.deepEqual(names, ["p1_after_row", "p2_held_row"]);
    } finally {
      verify.store.close();
    }
  },
);

void test(
  "2067-r2 F1 (spy): no opener/reader/validator opens any fd on db/-wal/-shm/-journal while store is open",
  { timeout: 15_000 },
  () => {
    const dbPath = join(ROOT, "spy.db");
    const aliasPath = join(ROOT, "spy-alias.db");
    const opened = openOrCreateLineageStore(dbPath, { nowMs: 1 });
    assert.equal(opened.kind, "ok");
    symlinkSync(dbPath, aliasPath);

    const openedPaths: string[] = [];
    const origOpenSync = fs.openSync;
    fs.openSync = (p, ...rest) => {
      openedPaths.push(String(p));
      return origOpenSync(p, ...rest);
    };
    syncBuiltinESMExports();
    try {
      assert.equal(openSafeLineageReader(dbPath).kind, "error");
      assert.equal(openSafeLineageReader(aliasPath).kind, "error");
      assert.equal(validateSnapshotFiles(dbPath), "busy");
      assert.equal(validateSnapshotFiles(aliasPath), "busy");
      assert.equal(openOrCreateLineageStore(dbPath, { nowMs: 2 }).kind, "error");
      assert.equal(openOrCreateLineageStore(aliasPath, { nowMs: 2 }).kind, "error");
      assert.throws(() => openStateSnapshot(dbPath));
      assert.throws(() => openStateSnapshot(aliasPath));
      assert.throws(() => openExistingStore(dbPath));
    } finally {
      fs.openSync = origOpenSync;
      syncBuiltinESMExports();
      opened.store.close();
    }
    assert.deepEqual(
      openedPaths,
      [],
      `unexpected fd opens while store was open: ${JSON.stringify(openedPaths)}`,
    );
  },
);

void test(
  "2067-r2 F1 (cleanup): registry releases on close, double-close, and open/init throws",
  { timeout: 15_000 },
  () => {
    const dbPath = join(ROOT, "cleanup.db");
    const w = openOrCreateLineageStore(dbPath, { nowMs: 1 });
    assert.equal(w.kind, "ok");
    assert.equal(validateSnapshotFiles(dbPath), "busy");
    w.store.close();
    assert.throws(() => w.store.close()); // repeated close throws without underflowing registry
    assert.equal(validateSnapshotFiles(dbPath), "ok");
    const s1 = openStateStore(dbPath, { nowMs: 1 });
    const s2 = openStateStore(dbPath, { nowMs: 1 });
    s1.close();
    assert.throws(() => s1.close()); // second close on s1 must not release s2's refcount
    assert.equal(validateSnapshotFiles(dbPath), "busy");
    s2.close();
    assert.equal(validateSnapshotFiles(dbPath), "ok");
    const r = openSafeLineageReader(dbPath);
    assert.equal(r.kind, "ok");
    assert.equal(validateSnapshotFiles(dbPath), "busy");
    r.store.close();
    assert.equal(validateSnapshotFiles(dbPath), "ok");

    // Throw during openStateStore (beforeWrite throws) must release registry entry.
    assert.throws(() =>
      openStateStore(dbPath, {
        nowMs: 2,
        beforeWrite: () => {
          throw new Error("boom");
        },
      }),
    );
    assert.equal(validateSnapshotFiles(dbPath), "ok");

    // Throw during openStateReader and openExistingStore (non-WAL / schema mismatch) must release.
    const delV3 = join(ROOT, "del-v3.db");
    const seed = new DatabaseSync(delV3);
    const cut3 = STATE_STORE_SCHEMA_DDL.indexOf("CREATE TABLE IF NOT EXISTS pr_lineage");
    seed.exec(STATE_STORE_SCHEMA_DDL.slice(0, cut3));
    seed.prepare("INSERT INTO meta VALUES (1, 3, 1, 1)").run();
    seed.close();
    chmodSync(delV3, 0o600);
    assert.throws(() => openStateReader(delV3));
    assert.throws(() => openExistingStore(delV3));
    assert.equal(validateSnapshotFiles(delV3), "ok");
    const migrated = openOrCreateLineageStore(delV3, { nowMs: 3 });
    assert.equal(migrated.kind, "ok");
    migrated.store.close();
  },
);

const SNAPSHOT_ENTRY = new URL("./snapshot.ts", import.meta.url).href;

const readCursors = (dbPath: string): string[] => {
  const verify = openSafeLineageReader(dbPath);
  assert.equal(verify.kind, "ok");
  try {
    return (
      verify.store.db
        .prepare("SELECT stream_name FROM rollup_cursors ORDER BY stream_name")
        .all() as { stream_name: string }[]
    ).map((r) => r.stream_name);
  } finally {
    verify.store.close();
  }
};

void test(
  "2067-r3 F1 & sweep: symlink-dotdot, relative, trailing-slash, and file: URI never mismatch registry or drop locks",
  { timeout: 30_000 },
  () => {
    const base = join(ROOT, "r3-f1-base");
    const altInner = join(base, "alt", "inner");
    mkdirSync(altInner, { recursive: true });
    symlinkSync(altInner, join(base, "link"));
    const realDb = join(base, "alt", "db.sqlite");
    const decoyDb = join(base, "db.sqlite");
    for (const p of [realDb, decoyDb]) {
      const init = openOrCreateLineageStore(p, { nowMs: 1 });
      assert.equal(init.kind, "ok");
      init.store.close();
    }
    const viaLinkDotDot = `${base}/link/../db.sqlite`;

    // (a) openExistingStore("D/link/../db") must open D/alt/db AND register D/alt/db, never D/db.
    const s = openExistingStore(viaLinkDotDot);
    let bShort: ReturnType<typeof runB> | undefined;
    try {
      s.tx((db) => {
        db.prepare(
          "INSERT INTO rollup_cursors(stream_name, last_seq, updated_at_ms) VALUES ('a1', 1, 1)",
        ).run();
        assert.equal(validateSnapshotFiles(realDb), "busy");
        // (b) URI forms, trailing slash, and unresolvable symlink loop fail closed with action:.
        const loop = join(base, "loop.db");
        symlinkSync(loop, loop);
        const hasAct = (e: unknown) => e instanceof Error && e.message.includes("action:");
        for (const bad of [`file:${realDb}`, `FILE://${realDb}`, `${realDb}/`, loop]) {
          for (const fn of [
            () => openStateStore(bad),
            () => openStateReader(bad),
            () => openExistingStore(bad),
            () => openStateSnapshot(bad),
          ])
            assert.throws(fn, hasAct, bad);
          assert.equal(openOrCreateLineageStore(bad, { nowMs: 2 }).kind, "error");
          assert.equal(openSafeLineageReader(bad).kind, "error");
          assert.notEqual(validateSnapshotFiles(bad), "ok");
        }
        bShort = runB(realDb, "short");
        db.prepare(
          "INSERT INTO rollup_cursors(stream_name, last_seq, updated_at_ms) VALUES ('a2', 2, 1)",
        ).run();
      });
    } finally {
      s.close();
    }
    assert.ok(bShort !== undefined && bShort.kind !== "ok", JSON.stringify(bShort));
    assert.deepEqual(runB(realDb, "commit"), { phase: "tx", kind: "ok" });
    assert.deepEqual(readCursors(realDb), ["a1", "a2", "b_row"]);
    assert.deepEqual(readCursors(decoyDb), []);

    // Relative path and hard-link/bind-mount alias open/match the exact same (dev, ino).
    const relPath = relative(process.cwd(), realDb);
    const hardDb = join(base, "hard-alias.sqlite");
    linkSync(realDb, hardDb);
    const relOpen = openExistingStore(relPath);
    try {
      assert.equal(validateSnapshotFiles(realDb), "busy");
      assert.equal(validateSnapshotFiles(relPath), "busy");
      assert.equal(validateSnapshotFiles(hardDb), "busy");
      assert.throws(() => openExistingStore(hardDb));
    } finally {
      relOpen.close();
    }
  },
);

void test(
  "2067-r3 F2: sidecar paths (-shm/-wal/-journal, case, symlink, hardlink) rejected before SQLite open",
  { timeout: 20_000 },
  () => {
    const dbPath = join(ROOT, "r3-f2-sidecar.db");
    const init = openOrCreateLineageStore(dbPath, { nowMs: 1 });
    assert.equal(init.kind, "ok");
    const { store } = init;
    const shmSym = join(ROOT, "r3-f2-sym.db");
    const shmHard = join(ROOT, "r3-f2-hard.db");
    let bShort: ReturnType<typeof runB> | undefined;
    try {
      store.tx((db) => {
        db.prepare(
          "INSERT INTO rollup_cursors(stream_name, last_seq, updated_at_ms) VALUES ('a1', 1, 1)",
        ).run();
        symlinkSync(`${dbPath}-shm`, shmSym);
        linkSync(`${dbPath}-shm`, shmHard);
        const hasAct = (e: unknown) => e instanceof Error && e.message.includes("action:");
        for (const sc of [
          `${dbPath}-shm`,
          `${dbPath}-wal`,
          `${dbPath}-journal`,
          `${dbPath}-SHM`,
          shmSym,
          shmHard,
        ]) {
          for (const fn of [
            () => openStateReader(sc),
            () => openStateStore(sc),
            () => openExistingStore(sc),
            () => openStateSnapshot(sc),
          ])
            assert.throws(fn, hasAct, sc);
          assert.equal(openSafeLineageReader(sc).kind, "error", sc);
          assert.equal(openOrCreateLineageStore(sc, { nowMs: 2 }).kind, "error", sc);
          assert.notEqual(validateSnapshotFiles(sc), "ok", sc);
        }
        bShort = runB(dbPath, "short");
        db.prepare(
          "INSERT INTO rollup_cursors(stream_name, last_seq, updated_at_ms) VALUES ('a2', 2, 1)",
        ).run();
      });
    } finally {
      store.close();
    }
    assert.ok(bShort !== undefined && bShort.kind !== "ok", JSON.stringify(bShort));
    assert.deepEqual(runB(dbPath, "commit"), { phase: "tx", kind: "ok" });
    assert.deepEqual(readCursors(dbPath), ["a1", "a2", "b_row"]);
  },
);

void test(
  "2067-r3 F3: worker_threads Worker fails closed on all openers/validators and preserves main-thread POSIX locks",
  { timeout: 20_000 },
  async () => {
    const dbPath = join(ROOT, "r3-f3-worker.db");
    const init = openOrCreateLineageStore(dbPath, { nowMs: 1 });
    assert.equal(init.kind, "ok");
    const { store } = init;
    const sab = new SharedArrayBuffer(16);
    const ctrl = new Int32Array(sab);
    const worker = new Worker(
      `import { parentPort, workerData } from "node:worker_threads";
       const [ss, sn, c, p] = [await import(workerData.storeEntry), await import(workerData.snapEntry), new Int32Array(workerData.sab), workerData.dbPath];
       Atomics.store(c, 0, 1); Atomics.notify(c, 0); Atomics.wait(c, 1, 0, 5000);
       const th = (fn) => { try { fn(); return false; } catch (e) { return e instanceof Error && e.message.includes("action:"); } };
       parentPort.postMessage({ val: ss.validateSnapshotFiles(p), reader: ss.openSafeLineageReader(p).kind, writer: ss.openOrCreateLineageStore(p, { nowMs: 2 }).kind, snapThrew: th(() => sn.openStateSnapshot(p)), existingThrew: th(() => ss.openExistingStore(p)), stateReaderThrew: th(() => ss.openStateReader(p)) });
       Atomics.store(c, 2, 1); Atomics.notify(c, 2);`,
      {
        eval: true,
        workerData: { dbPath, storeEntry: STORE_ENTRY, snapEntry: SNAPSHOT_ENTRY, sab },
      },
    );
    let workerOut: Record<string, unknown> | undefined;
    worker.once("message", (msg: Record<string, unknown>) => {
      workerOut = msg;
    });
    let bShort: ReturnType<typeof runB> | undefined;
    try {
      assert.notEqual(Atomics.wait(ctrl, 0, 0, 8000), "timed-out");
      store.tx((db) => {
        db.prepare(
          "INSERT INTO rollup_cursors(stream_name, last_seq, updated_at_ms) VALUES ('a1', 1, 1)",
        ).run();
        Atomics.store(ctrl, 1, 1);
        Atomics.notify(ctrl, 1);
        assert.notEqual(Atomics.wait(ctrl, 2, 0, 8000), "timed-out");
        bShort = runB(dbPath, "short");
        db.prepare(
          "INSERT INTO rollup_cursors(stream_name, last_seq, updated_at_ms) VALUES ('a2', 2, 1)",
        ).run();
      });
    } finally {
      store.close();
      await worker.terminate();
    }
    assert.deepEqual(workerOut, {
      val: "busy",
      reader: "error",
      writer: "error",
      snapThrew: true,
      existingThrew: true,
      stateReaderThrew: true,
    });
    assert.ok(bShort !== undefined && bShort.kind !== "ok", JSON.stringify(bShort));
    assert.deepEqual(runB(dbPath, "commit"), { phase: "tx", kind: "ok" });
    assert.deepEqual(readCursors(dbPath), ["a1", "a2", "b_row"]);
    // Reverse F3: Worker holds openStateStore tx(); main thread fails closed on validateSnapshotFiles.
    const c2 = new Int32Array(new SharedArrayBuffer(12));
    const w2 = new Worker(
      `import { workerData } from "node:worker_threads";
       const { openStateStore } = await import(workerData.storeEntry);
       const c = new Int32Array(workerData.sab);
       const s = openStateStore(workerData.dbPath);
       try {
         s.tx((db) => {
           db.prepare("INSERT INTO rollup_cursors(stream_name, last_seq, updated_at_ms) VALUES ('w1', 3, 1)").run();
           Atomics.store(c, 0, 1); Atomics.notify(c, 0);
           Atomics.wait(c, 1, 0, 5000);
         });
       } finally { s.close(); Atomics.store(c, 2, 1); Atomics.notify(c, 2); }`,
      { eval: true, workerData: { dbPath, storeEntry: STORE_ENTRY, sab: c2.buffer } },
    );
    try {
      assert.notEqual(Atomics.wait(c2, 0, 0, 8000), "timed-out");
      assert.equal(validateSnapshotFiles(dbPath), "busy");
      assert.notEqual(runB(dbPath, "short").kind, "ok");
      Atomics.store(c2, 1, 1);
      Atomics.notify(c2, 1);
      assert.notEqual(Atomics.wait(c2, 2, 0, 8000), "timed-out");
    } finally {
      await w2.terminate();
    }
    assert.deepEqual(readCursors(dbPath), ["a1", "a2", "b_row", "w1"]);
  },
);
