import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../tooling/process-timeout.fixture.ts";

const limit = { timeout: PROCESS_HANG_TIMEOUT_MS };
const fixture = (t: TestContext) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "posix-store-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const refused = (error: unknown) =>
  error instanceof Error &&
  "errcode" in error &&
  error.errcode === 5 &&
  error.message.includes("action:");
function runChild(code: string, path: string) {
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", code, path], {
    encoding: "utf8",
    timeout: PROCESS_HANG_TIMEOUT_MS,
  });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}
void test("C1 worker exits without opening any disk entry point", limit, (t) => {
  const dir = fixture(t);
  const entry = new URL("./entry.ts", import.meta.url).href;
  const snapshot = new URL("./snapshot.ts", import.meta.url).href;
  const code = `
 const {Worker}=await import("node:worker_threads");
 const {once}=await import("node:events");
 const worker=new Worker(\`
 (async()=>{
 const api={...await import("${entry}"),...await import("${snapshot}")};
 const {workerData,parentPort}=await import("node:worker_threads");
 for(const name of ["openStateStore","openOrCreateLineageStore","openStateReader","openStateSnapshot","validateSnapshotFiles","openExistingStore","openSafeLineageReader"]){
 try{api[name](workerData)}catch(e){if(e.errcode===5&&e.message.includes("action:"))parentPort.postMessage(name)}
 }
 process.exit(7);
 })()
 \`,{eval:true,workerData:process.argv[1]});
 const calls=new Set();
 worker.on("message",name=>calls.add(name));
 const [exit]=await once(worker,"exit");
 const {readdirSync}=await import("node:fs");
 const {dirname}=await import("node:path");
 console.log(exit,calls.size,readdirSync(dirname(process.argv[1])).length);
 const api=await import("${entry}");
 api.openStateStore(process.argv[1]).close();
 `;
  assert.equal(runChild(code, join(dir, "db")), "7 7 0");
});
async function api() {
  return { ...(await import("./entry.ts")), ...(await import("./snapshot.ts")) };
}
async function setup(t: TestContext) {
  const dir = fixture(t);
  mkdirSync(join(dir, "alt", "inner"), { recursive: true });
  symlinkSync("alt/inner", join(dir, "link"));
  const path = join(dir, "alt", "db");
  const a = await api();
  const store = a.openStateStore(relative(process.cwd(), path));
  t.after(() => store.close());
  return { dir, path, a, store };
}
function nested(a: Awaited<ReturnType<typeof api>>, path: string) {
  for (const open of [
    a.validateSnapshotFiles,
    a.openSafeLineageReader,
    a.openStateSnapshot,
    a.openOrCreateLineageStore,
    a.openExistingStore,
  ])
    assert.throws(() => open(path), refused);
}
void test("C2 relative, symlink traversal and hard link share identity", limit, async (t) => {
  const { dir, path, a } = await setup(t);
  const hard = join(dir, "hard.db");
  linkSync(path, hard);
  for (const p of [relative(process.cwd(), path), dir + "/link/../db", hard]) nested(a, p);
  unlinkSync(hard);
});
const attempt = (path: string) =>
  runChild(
    `
 const {DatabaseSync}=await import("node:sqlite");
 const db=new DatabaseSync(process.argv[1]);
 try{db.exec("BEGIN IMMEDIATE; INSERT INTO events VALUES ('b'); COMMIT");console.log("ok")}
 catch(e){console.log(e.errcode)}finally{db.close()}
`,
    path,
  );
for (const sidecars of [true, false]) {
  void test(
    sidecars
      ? "C3 sidecar aliases preserve the writer lock"
      : "C4 nested opens preserve the writer lock",
    limit,
    async (t) => {
      const { dir, path, a, store } = await setup(t);
      store.db.exec("CREATE TABLE events(id TEXT)");
      store.tx((db) => {
        db.exec("INSERT INTO events VALUES ('a')");
        if (sidecars) {
          const hard = join(dir, "alias.sqlite"),
            sym = join(dir, "sym");
          linkSync(path + "-shm", hard);
          symlinkSync(path + "-shm", sym);
          for (const p of [
            hard,
            sym,
            path + "-shm",
            path + "-SHM",
            path + "-wal",
            path + "-journal",
          ])
            for (const open of [a.openStateStore, a.openStateReader, a.openOrCreateLineageStore])
              assert.throws(() => open(p), refused);
          unlinkSync(hard);
        } else nested(a, path);
        assert.equal(attempt(path), "5");
        db.exec("INSERT INTO events VALUES ('c')");
      });
      store.close();
      const rows = () => {
        const reader = a.openStateReader(path);
        try {
          return reader.db
            .prepare("SELECT id FROM events ORDER BY id")
            .all()
            .map((r) => r.id);
        } finally {
          reader.close();
        }
      };
      assert.deepEqual(rows(), ["a", "c"]);
      assert.equal(attempt(path), "ok");
      assert.deepEqual(rows(), ["a", "b", "c"]);
    },
  );
}
void test("C5 invalid paths never redirect or create files", limit, async (t) => {
  const d = fixture(t),
    a = await api();
  symlinkSync("loop", join(d, "loop"));
  mkdirSync(join(d, "dir"));
  for (let i = 0; i < 41; i++) symlinkSync(i === 40 ? "dir" : String(i + 1), join(d, String(i)));
  const before = readdirSync(d);
  for (const p of [
    d + "/loop/../db",
    d + "/0/../db",
    d + "/missing/../db",
    "file:" + d + "/db",
    d + "/db\0x",
    d + "/dir/",
    "",
    ":memory:",
  ]) {
    assert.throws(() => a.resolveLineageStorePath({ env: {}, stateDb: p }));
    for (const open of [
      a.openStateStore,
      a.openStateReader,
      a.openOrCreateLineageStore,
      a.openSafeLineageReader,
      a.openExistingStore,
      a.openStateSnapshot,
      a.validateSnapshotFiles,
    ])
      assert.throws(() => open(p));
    assert.deepEqual(readdirSync(d), before);
  }
});
void test("C6 isolation checks and returns the kernel path", limit, async (t) => {
  const home = fixture(t),
    a = await api();
  const cfg = join(home, ".config", "agent-orchestration");
  const alt = join(home, "alt");
  mkdirSync(cfg, { recursive: true });
  mkdirSync(join(alt, "inner"), { recursive: true });
  symlinkSync(join(alt, "inner"), join(cfg, "link"));
  const raw = cfg + "/link/../state.db";
  const resolve = () =>
    a.resolveLineageStorePath({
      env: { HOME: home, AO_DAEMON_STATE_STORE: raw },
      osHomedir: () => home,
    });
  assert.deepEqual(resolve(), { kind: "path", path: join(alt, "state.db"), derived: false });
  symlinkSync(join(alt, "state.db"), join(cfg, "state.db"));
  assert.deepEqual(resolve(), { kind: "path", path: join(cfg, "lineage.db"), derived: true });
});
async function unchanged(d: string, action?: string) {
  const a = await api();
  const files = readdirSync(d);
  const bytes = files.map((file) => readFileSync(join(d, file)));
  for (const open of [a.openSafeLineageReader, a.openOrCreateLineageStore]) {
    const res = open(join(d, "db"));
    if (res.kind === "ok") res.store.close();
    assert.equal(res.kind, "error");
    assert.equal(res.reason, "state-store-unavailable");
    if (action !== undefined) assert.equal(res.action, action);
    assert.deepEqual(readdirSync(d), files);
    files.forEach((file, i) =>
      assert.ok(bytes[i]?.equals(readFileSync(join(d, file))) === true, file),
    );
  }
}
const view = "CREATE VIEW v AS SELECT 1";
const drop = "CREATE TABLE x(id INTEGER PRIMARY KEY AUTOINCREMENT); DROP TABLE x";
const metadata = ["PRAGMA user_version=9", "PRAGMA application_id=42", drop];
for (const [mode, statements] of [
  [
    "DELETE",
    [
      "CREATE TABLE foreign_tbl(x)",
      view,
      ...metadata,
      view + "; CREATE TRIGGER tr INSTEAD OF DELETE ON v BEGIN SELECT 1; END",
    ],
  ],
  ["WAL", [view, ...metadata, "CREATE TABLE meta(x INT)"]],
] as const) {
  for (const sql of statements)
    void test("C7 preserves " + mode + " " + sql, limit, async (t) => {
      const d = fixture(t),
        p = join(d, "db"),
        db = new DatabaseSync(p);
      db.exec("PRAGMA journal_mode=" + mode + "; " + sql);
      db.close();
      chmodSync(p, 0o600);
      await unchanged(d);
      if (mode === "WAL" && sql === view) {
        writeFileSync(p + "-shm", Buffer.alloc(32768), { mode: 0o600 });
        writeFileSync(p + "-wal", "", { mode: 0o600 });
        await unchanged(d);
      }
    });
}
void test("C7 uncheckpointed view remains locked and unchanged", limit, async (t) => {
  const d = fixture(t),
    path = join(d, "db");
  writeFileSync(path, "", { mode: 0o600 });
  const writer = spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
 import {DatabaseSync} from "node:sqlite";
 const db=new DatabaseSync(process.argv[1]);
 db.exec("PRAGMA journal_mode=WAL; CREATE VIEW v AS SELECT 1; BEGIN IMMEDIATE");
 process.once("message",()=>{db.close();process.disconnect()});
 process.send("ready");
 `,
      path,
    ],
    { stdio: ["ignore", "ignore", "inherit", "ipc"], timeout: PROCESS_HANG_TIMEOUT_MS },
  );
  t.after(() => {
    if (writer.exitCode === null) writer.kill();
  });
  const exited = once(writer, "exit");
  await Promise.race([
    once(writer, "message"),
    exited.then(() => {
      throw new Error("writer failed");
    }),
  ]);
  assert.ok(!readFileSync(path).includes("CREATE VIEW"));
  assert.ok(readFileSync(path + "-wal").includes("CREATE VIEW"));
  await unchanged(d);
  assert.equal(attempt(path), "5");
  writer.send("close");
  await exited;
});
function crash(path: string, sql: string) {
  const result = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
 import {DatabaseSync} from "node:sqlite";
 const db=new DatabaseSync(process.argv[1]);
 db.exec(process.argv[2]);
 process.kill(process.pid,"SIGKILL");
 `,
      path,
      sql,
    ],
    { timeout: PROCESS_HANG_TIMEOUT_MS },
  );
  assert.equal(result.signal, "SIGKILL");
}
void test("C7 hot DELETE journal survives rejection", limit, async (t) => {
  const d = fixture(t),
    path = join(d, "db");
  writeFileSync(path, "", { mode: 0o600 });
  crash(
    path,
    "PRAGMA journal_mode=DELETE; CREATE TABLE foreign_tbl(x); INSERT INTO foreign_tbl VALUES(zeroblob(65536)); PRAGMA cache_size=2; BEGIN IMMEDIATE; UPDATE foreign_tbl SET x=randomblob(65536)",
  );
  assert.equal(readFileSync(path + "-journal")[0], 0xd9);
  await unchanged(d);
});
async function largeStore(t: TestContext) {
  const d = fixture(t),
    path = join(d, "db"),
    a = await api();
  const store = a.openStateStore(path);
  store.db.exec("CREATE TABLE bulk(x); INSERT INTO bulk VALUES(zeroblob(134217728))");
  store.close();
  chmodSync(path, 0o600);
  return { d, path, a };
}
void test(
  "C7(k) over 128 MiB with v5 only in WAL after SIGKILL preserves all files",
  limit,
  async (t) => {
    const { d, path } = await largeStore(t);
    crash(path, "PRAGMA wal_autocheckpoint=0; UPDATE meta SET schema_version=5");
    assert.ok(readFileSync(path + "-wal").length > 32);
    await unchanged(
      d,
      "checkpoint lineage.db with the matching engine/SQLite version (PRAGMA wal_checkpoint(TRUNCATE)), or move lineage.db, lineage.db-wal and lineage.db-shm aside so the next write recreates a clean v4 store",
    );
  },
);
void test("C7(k) over 128 MiB recovers committed lineage after SIGKILL", limit, async (t) => {
  const { d, path, a } = await largeStore(t);
  crash(
    path,
    "PRAGMA wal_autocheckpoint=0; INSERT INTO pr_lineage VALUES('owner/repo','1','chain',0,0,'head','[]',0,'[]',1,1)",
  );
  for (const open of [a.openSafeLineageReader, a.openOrCreateLineageStore]) {
    const result = open(path);
    assert.equal(result.kind, "ok");
    try {
      assert.equal(
        result.store.db.prepare("SELECT lineage_id FROM pr_lineage").get()?.lineage_id,
        "chain",
      );
    } finally {
      result.store.close();
    }
  }
  assert.deepEqual(readdirSync(d), ["db"]);
});
void test(
  "C8 failed opens, rollback and repeated close release only their own handle",
  limit,
  async (t) => {
    const d = fixture(t),
      a = await api(),
      p = join(d, "db");
    const first = a.openStateStore(p);
    first.db.exec("UPDATE meta SET schema_version=5");
    first.close();
    for (const open of [a.openExistingStore, a.openStateStore]) assert.throws(() => open(p));
    writeFileSync(p, "corrupt");
    for (const open of [a.openExistingStore, a.openStateStore]) assert.throws(() => open(p));
    writeFileSync(p, "");
    const store = a.openStateStore(p);
    assert.throws(
      () =>
        store.tx(() => {
          throw new Error("abort");
        }),
      { message: "abort" },
    );
    store.close();
    chmodSync(p, 0o644);
    assert.equal(a.openOrCreateLineageStore(p).kind, "error");
    chmodSync(p, 0o600);
    const next = a.openExistingStore(p);
    store.close();
    nested(a, p);
    next.close();
    a.openExistingStore(p).close();
  },
);

void test(
  "simultaneous WAL writers increment both versions and record a conflict",
  { timeout: PROCESS_HANG_TIMEOUT_MS },
  async (t) => {
    const { store, path, a: apiModule } = await setup(t);
    const input = {
      repo: "example/project",
      refKey: "pr:1",
      roundRunId: "round",
      findingId: "finding",
      originalClass: "regression-vs-base",
      adjudicatedClass: "accepted-risk",
      reasonCode: "unreachable_guard",
      note: "Guard cannot be reached.",
      actorRole: "orchestrator",
      actorRunId: "coordinator-1",
      implementerRuns: new Set(["implementer"]),
      fencingToken: 0,
      nowMs: 100,
    } as const;

    const entry = new URL("./entry.ts", import.meta.url).href;
    const actions = (["follow-up", "blocking"] as const).map((adjudicatedClass) => {
      const code = `
 const {openStateStore,upsertAdjudication}=await import(${JSON.stringify(entry)});
 const store=openStateStore(process.argv[1]);
 process.once("message",(decision)=>{
 try{upsertAdjudication(store,decision)}
 finally{store.close(); process.disconnect()}
 });
 process.send("ready");
 `;
      const child = spawn(process.execPath, ["--input-type=module", "-e", code, path], {
        serialization: "advanced",
        stdio: ["ignore", "ignore", "inherit", "ipc"],
        timeout: PROCESS_HANG_TIMEOUT_MS,
      });
      t.after(() => {
        if (child.exitCode === null) child.kill();
      });
      const finished = once(child, "exit").then(([status]) => {
        assert.equal(status, 0);
      });
      const ready = Promise.race([
        once(child, "message"),
        finished.then(() => {
          throw new Error("Writer exited before ready");
        }),
      ]);
      return { child, ready, finished, adjudicatedClass };
    });
    await Promise.all(actions.map((a) => a.ready));
    for (const a of actions)
      a.child.send({
        ...input,
        adjudicatedClass: a.adjudicatedClass,
        actorRunId: a.adjudicatedClass,
      });
    await Promise.all(actions.map((a) => a.finished));
    const result = apiModule.getAdjudication(store, input);
    assert.equal(result?.adjudicatedClass, "blocking");
    assert.equal(result.version, 2);
    assert.equal(result.conflictFlag, true);
  },
);

void test(
  "T9 creator commits between the missing meta lookup and the schema listing",
  limit,
  async (t) => {
    const d = fixture(t),
      path = join(d, "db"),
      a = await api();
    const seed = new DatabaseSync(path);
    seed.exec("PRAGMA journal_mode=WAL");
    seed.close();
    chmodSync(path, 0o600);
    const prepare = Reflect.get(DatabaseSync.prototype, "prepare");
    let queries = 0;
    // The first statement saw no meta. Commit before the second statement enumerates tables.
    t.mock.method(DatabaseSync.prototype, "prepare", function (this: DatabaseSync, sql: string) {
      if (sql.includes("FROM sqlite_master") && ++queries === 2) {
        runChild(
          `
 import {openStateStore} from ${JSON.stringify(new URL("./entry.ts", import.meta.url).href)};
 openStateStore(process.argv[1],{nowMs:777}).close();
 `,
          path,
        );
      }
      return prepare.call(this, sql);
    });
    const result = a.openOrCreateLineageStore(path, { nowMs: 999, busyTimeoutMs: 10000 });
    assert.equal(result.kind, "ok");
    try {
      assert.ok(queries >= 3);
      assert.equal(
        result.store.db.prepare("SELECT created_at_ms FROM meta").get()?.created_at_ms,
        777,
      );
    } finally {
      result.store.close();
    }
  },
);
