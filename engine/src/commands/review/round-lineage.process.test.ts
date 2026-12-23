// The real ports of a round's cross-PR lineage (CRA #1329 P1-1; cases.md LW1, LW2, LW4, LW5, LW6b):
// the writer opens only a v4 store a reader accepts, so lineage turned off and a missing, older,
// newer or broken store never create, migrate or change the file; the observation is the range's
// production blobs at head; the start reads the row's own repo and ref over its range's metrics.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import {
  isFullOid,
  openLineageReader,
  openStateStore,
  recordCertifiedBlob,
  recordInferredLineage,
  resolveLineageStart,
  STATE_STORE_SCHEMA_DDL,
} from "../../state-store/entry.ts";
import { PyValueError } from "../landing/forge/errors.ts";
import { gitEnv, repository, temp } from "../landing/forge/merged-lineage-harness.process.test.ts";
import { certifyRound, lineageStart, lineageWriter, rangeObserve } from "./entry.ts";
import type { LineageWriter, Row } from "./entry.ts";

const v4 = (name: string): string => {
  const path = join(temp, name);
  openStateStore(path, { nowMs: 1 }).close();
  return path;
};
/** A v4 store whose meta claims `version`. */
const claiming = (name: string, version: number): string => {
  const path = v4(name);
  const store = openStateStore(path, { nowMs: 1 });
  store.db.prepare("UPDATE meta SET schema_version = ? WHERE singleton = 1").run(version);
  store.close();
  return path;
};
const reasonOf = (writer: () => LineageWriter): string => {
  const access = writer();
  if (access.ok) access.store.close();
  return access.ok ? "ok" : access.reason;
};

void test("the writer refuses lineage turned off and any store it would create or migrate, and leaves it as it was (LW5, LW6b)", () => {
  const ok = v4("writer-ok.sqlite");
  const missing = join(temp, "writer-missing.sqlite");
  const older = claiming("writer-older.sqlite", 3);
  const newer = claiming("writer-newer.sqlite", 5);
  const broken = join(temp, "writer-broken.sqlite");
  writeFileSync(broken, "not a database\n");
  // A v4 store a writer would switch back to WAL: the reader refuses it, and so does the writer.
  const rollback = v4("writer-rollback.sqlite");
  const journal = new DatabaseSync(rollback);
  journal.exec("PRAGMA journal_mode=DELETE");
  journal.close();
  const files = [older, newer, broken, rollback];
  const before = files.map((path) => readFileSync(path));
  const cases: [string | undefined, Readonly<Record<string, string>>, string][] = [
    [ok, {}, "ok"],
    [ok, { AO_NO_DAEMON: "1" }, "daemon-disabled"],
    [ok, { AO_ENGINE: "python" }, "python-engine"],
    [broken, { AO_NO_DAEMON: "1" }, "daemon-disabled"],
    [ok, { AO_NO_DAEMON: "0", AO_ENGINE: "typescript" }, "ok"],
    [undefined, {}, "no-state-store"],
    ["", {}, "no-state-store"],
    [missing, {}, "state-store-unavailable"],
    [older, {}, "state-store-outdated"],
    [newer, {}, "state-store-unsupported"],
    [broken, {}, "state-store-unavailable"],
    [rollback, {}, "state-store-unavailable"],
  ];
  for (const [path, env, reason] of cases)
    assert.equal(
      reasonOf(lineageWriter(path, env)),
      reason,
      `${String(path)} ${JSON.stringify(env)}`,
    );
  assert.equal(existsSync(missing), false);
  assert.deepEqual(
    files.map((path) => readFileSync(path)),
    before,
  );
  // The store it opens is the writer's: a certified row lands in it.
  const access = lineageWriter(ok, {})();
  assert.ok(access.ok);
  try {
    access.store.db.prepare("SELECT count(*) AS n FROM certified_blobs").get();
  } finally {
    access.store.close();
  }
});

/** A checkout with a base commit and a head that adds production, test and doc files. */
function pr(name: string) {
  const checkout = repository(name);
  checkout.write("README.md", "# r\n");
  const base = checkout.commit("base");
  checkout.write("src/a.ts", "export const a = 1;\n");
  checkout.write("lib/b.ts", "export const b = 1;\n");
  checkout.write("src/a.test.ts", "test\n");
  checkout.write("docs/x.md", "notes\n");
  const head = checkout.commit("PR 12");
  return { ...checkout, base, head };
}
const git = (cwd: string) => ({ cwd, env: gitEnv });

void test("the observation is the range's production blobs at head; a non-UTF-8 range is none (LW4)", () => {
  const { cwd, base, head } = pr("observe");
  const observed = rangeObserve(git(cwd))(base, head);
  assert.ok(observed !== undefined);
  assert.deepEqual(
    observed.map((blob) => blob.path),
    ["lib/b.ts", "src/a.ts"],
  );
  for (const blob of observed) {
    assert.ok(isFullOid(blob.blobSha) && blob.blobSha.length === 40, blob.blobSha);
    assert.ok(isFullOid(blob.depsFingerprint) && blob.depsFingerprint.length === 64);
  }
  const latin = repository("observe-latin1");
  latin.write("README.md", "# r\n");
  const from = latin.commit("base");
  writeFileSync(Buffer.concat([Buffer.from(join(latin.cwd, "é")), Buffer.from([0xe9])]), "x");
  const to = latin.commit("PR");
  assert.equal(rangeObserve(git(latin.cwd))(from, to), undefined);
});

const NOTICE = "lineage: v1 r1 without cross-PR lineage";
const rowOf = (ref: string, base: unknown, head: unknown): Row => ({
  event: "review-round",
  repo: "o/r",
  ref,
  base,
  head,
});

void test("the first round's start reads the row's own keys over its range, and says why there is none (LW1, LW2)", () => {
  const { cwd, base, head } = pr("start");
  const stateDb = v4("start.sqlite");
  const start = (path: string | undefined, env: Row = {}, dir = cwd) =>
    lineageStart(path, env as Record<string, string>, git(dir));
  const url = "https:-github.com-o-r-pull-12";
  assert.deepEqual(start(undefined)(rowOf(url, base, head)), {
    notice: `${NOTICE} (no state store is configured)`,
  });
  // The environment refuses before git runs: a directory that is no checkout is never read.
  const nowhere = join(temp, "not-a-checkout");
  assert.deepEqual(start(stateDb, { AO_NO_DAEMON: "1" }, nowhere)(rowOf(url, base, head)), {
    notice: `${NOTICE} (AO_NO_DAEMON=1 turns lineage off)`,
  });
  assert.deepEqual(start(stateDb)(rowOf(url, null, head)), {
    notice: `${NOTICE} (the round has no range)`,
  });
  assert.deepEqual(start(stateDb, {}, nowhere)(rowOf(url, base, head)), {
    notice: `${NOTICE} (the git range failed)`,
  });
  const broken = join(temp, "start-broken.sqlite");
  writeFileSync(broken, "not a database\n");
  assert.deepEqual(start(broken)(rowOf(url, base, head)), {
    notice: `${NOTICE} (the state store cannot be opened)`,
  });
  // A store that opens but fails to read starts the PR as Python does, and says so.
  const unreadable = v4("start-unreadable.sqlite");
  const raw = openStateStore(unreadable, { nowMs: 1 });
  raw.db.exec("ALTER TABLE pr_lineage RENAME TO pr_lineage_gone");
  raw.close();
  const failed = start(unreadable)(rowOf(url, base, head));
  assert.equal(failed.notice, `${NOTICE} (the state store failed)`);
  assert.ok(failed.start?.status === "no-lineage" && failed.start.reason === "state-store-error");
  const bytes = readFileSync(stateDb);
  const root = start(stateDb)(rowOf(url, base, head));
  assert.deepEqual(Object.keys(root), ["start"]);
  assert.ok(root.start?.status === "lineage");
  assert.deepEqual([root.start.depth, root.start.version, root.start.scopeRatchet], [0, 1, false]);
  assert.deepEqual(readFileSync(stateDb), bytes);

  // A's closing (B6g2b stands in) records its lineage under the row's own spelling of its ref.
  const store = openStateStore(stateDb, { nowMs: 3 });
  const closing = { repo: "o/r", prRef: url, prodFiles: ["lib/b.ts", "src/a.ts"], prodLoc: 2 };
  recordInferredLineage(store, { ...closing, linkedIssues: [], closedHeadSha: head, nowMs: 3 });
  store.close();
  const follow = repository("start-follow-up");
  follow.write("README.md", "# r\n");
  const from = follow.commit("base");
  follow.write("src/a.ts", "export const a = 2;\n");
  follow.write("lib/b.ts", "export const b = 2;\n");
  // Tests and docs count for nothing: over every file, the similarity would be 2/5.
  for (const path of ["docs/y.md", "src/a.test.ts", "tests/t.ts"]) follow.write(path, "x\n");
  const to = follow.commit("PR 13");
  const next = lineageStart(stateDb, {}, git(follow.cwd))(rowOf("PR-13", from, to));
  assert.ok(next.start?.status === "lineage", JSON.stringify(next));
  assert.deepEqual(
    [next.start.depth, next.start.version, next.start.scopeRatchet, next.start.parent?.prRef],
    [1, 2, true, url],
  );
  assert.equal(next.notice, undefined);
  // A closed PR's own row is never its parent: a later first round of A stays at the root.
  const again = lineageStart(stateDb, {}, git(cwd))(rowOf(url, base, head));
  assert.ok(again.start?.status === "lineage");
  assert.equal(again.start.depth, 0);
});

void test("a review row names no issue, so the PR's own ref never joins it to a parent (CRA P1-1)", () => {
  // A closed linking issue #13; B is spelled #13 (a forge where merge requests and issues number
  // apart). At a similarity between the issue route's 0.4 and a plain match's 0.6, only a shared
  // linked issue would make A the parent of B.
  const stateDb = v4("start-issues.sqlite");
  const store = openStateStore(stateDb, { nowMs: 3 });
  const parent = { repo: "o/r", prRef: "PR-12", prodFiles: ["lib/b.ts", "src/a.ts"], prodLoc: 2 };
  const closedHeadSha = "1".repeat(40);
  const linkedIssues = ["github.com/o/r#13"];
  recordInferredLineage(store, { ...parent, linkedIssues, closedHeadSha, nowMs: 3 });
  store.close();
  const checkout = repository("start-issues");
  checkout.write("README.md", "# r\n");
  const base = checkout.commit("base");
  const files = ["lib/b.ts", "src/a.ts", "src/c.ts", "src/d.ts"];
  for (const path of files) checkout.write(path, "x\n");
  const head = checkout.commit("PR 13");
  const own = lineageStart(
    stateDb,
    {},
    git(checkout.cwd),
  )(rowOf(linkedIssues[0] ?? "", base, head));
  assert.ok(own.start?.status === "lineage");
  assert.equal(own.start.depth, 0);
  // With its own ref passed as a linked issue, A would be B's parent.
  const access = openLineageReader(stateDb, {});
  const input = { repo: "o/r", prRef: linkedIssues[0] ?? "", prodFiles: files, prodLoc: 4 };
  const wrong = resolveLineageStart(access, { ...input, linkedIssues });
  if (access.ok) access.store.close();
  assert.ok(wrong.status === "lineage");
  assert.equal(wrong.depth, 1);
});

void test("a hostile range names its fixed cause in the start's notice (#1604 design)", () => {
  const stateDb = v4("start-hostile.sqlite");
  const { cwd, base, head } = pr("start-hostile");
  const bad = join(temp, "start-bad-include.config");
  writeFileSync(bad, "[[[ not a config\n");
  appendFileSync(join(cwd, ".git/config"), `[include]\n\tpath = ${bad}\n`);
  const got = lineageStart(stateDb, {}, git(cwd))(rowOf("12", base, head));
  assert.deepEqual(got, { notice: `${NOTICE} (the git range failed)` });
  const latin = repository("start-latin1");
  latin.write("README.md", "# r\n");
  const from = latin.commit("base");
  writeFileSync(Buffer.concat([Buffer.from(join(latin.cwd, "é")), Buffer.from([0xe9])]), "x");
  const to = latin.commit("PR");
  assert.deepEqual(lineageStart(stateDb, {}, git(latin.cwd))(rowOf("12", from, to)), {
    notice: `${NOTICE} (a changed path is not UTF-8)`,
  });
});

/** A real v3 store's bytes in WAL mode (before the v4 lineage tables). */
function v3Bytes(name: string): Buffer {
  const path = join(temp, name);
  const legacy = new DatabaseSync(path);
  const end = STATE_STORE_SCHEMA_DDL.indexOf("CREATE TABLE IF NOT EXISTS pr_lineage");
  legacy.exec(`PRAGMA journal_mode=WAL; ${STATE_STORE_SCHEMA_DDL.slice(0, end)}`);
  legacy.exec("INSERT INTO meta VALUES (1, 3, 10, 20)");
  legacy.close();
  return readFileSync(path);
}
const sha = (char: string) => char.repeat(40);
/** node:sqlite's connection methods, as properties a test may replace and restore. */
type Connection = {
  close: () => void;
  exec: (sql: string) => void;
  prepare: (sql: string) => ReturnType<DatabaseSync["prepare"]>;
};
const sqlite: Connection = DatabaseSync.prototype;
const round = {
  event: "review-round",
  run_id: "r1",
  result: "clean",
  base: sha("a"),
  head: sha("b"),
  dirty: false,
};
const clean = {
  repo: "o/r",
  prRef: "topic",
  outcome: "clean",
  replayed: false,
  row: round,
  rows: [[0, round]],
  options: { max_rounds: 3, stop_on_regression: false, after_cap_blocking: [] },
} as const;
const blob = { path: "src/a.ts", blobSha: sha("c"), depsFingerprint: "d".repeat(64) };
/** The PRs with a certified blob in the store at `path`, read without changing its schema. */
function certifiedRefs(path: string): string[] {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const rows = db.prepare("SELECT pr_ref FROM certified_blobs ORDER BY pr_ref").all();
    return rows.map((row) => String(row.pr_ref));
  } finally {
    db.close();
  }
}
/** A valid v4 store that holds another PR's certification. */
function foreignStore(name: string): string {
  const path = v4(name);
  const store = openStateStore(path, { nowMs: 1 });
  const foreign = { repo: "o/r", prRef: "foreign", path: "lib/f.ts", blobSha: sha("f") };
  const verified = { verifiedHeadSha: sha("e"), createdAtMs: 1 };
  recordCertifiedBlob(store, { ...foreign, depsFingerprint: "f".repeat(64), ...verified });
  store.close();
  return path;
}

void test("a store swapped after the writer checks it is never created, migrated or written (r1 F2, r2 F4)", () => {
  const older = v3Bytes("race-fixture-v3.sqlite");
  const { close } = sqlite;
  for (const swap of ["absent", "v3", "foreign"] as const) {
    const path = v4(`race-${swap}.sqlite`);
    const source = swap === "foreign" ? foreignStore("race-foreign-source.sqlite") : undefined;
    let swapped = false;
    const replace = () => {
      if (swapped) return;
      swapped = true;
      // os.replace() of a valid v4: the WAL auxiliaries the writer opened stay in place.
      if (source !== undefined) return renameSync(source, path);
      for (const file of [path, `${path}-wal`, `${path}-shm`]) rmSync(file, { force: true });
      if (swap === "v3") writeFileSync(path, older);
    };
    // The swap lands right after the writer's check: when it closes the connection it checked on, or
    // else when the round's blobs are observed, before the write.
    sqlite.close = function (this: Connection) {
      close.call(this);
      replace();
    };
    let got;
    try {
      const ports = { writer: lineageWriter(path, {}), observe: () => (replace(), [blob]) };
      got = certifyRound(clean, { ...ports, nowMs: () => 2 });
    } finally {
      sqlite.close = close;
    }
    assert.deepEqual([swapped, got.kind], [true, "warning"], swap);
    if (swap === "foreign") assert.deepEqual(certifiedRefs(path), ["foreign"]);
    else if (swap === "absent") assert.equal(existsSync(path), false);
    // Compared as bytes: a diff of two whole store images is too slow to print.
    else assert.equal(Buffer.compare(readFileSync(path), older), 0, "the v3 store changed");
  }
});

const BUMP = `const { DatabaseSync } = require("node:sqlite");
const db = new DatabaseSync(process.argv.at(-1));
db.exec("UPDATE meta SET schema_version = 5");
db.close();`;

void test("a schema bump committed while the round observes its blobs refuses the write (r2 F5)", () => {
  const bumps: [string, (path: string) => void][] = [
    [
      "hook",
      (path) => {
        const db = new DatabaseSync(path);
        db.exec("UPDATE meta SET schema_version = 5");
        db.close();
      },
    ],
    [
      "process",
      (path) => {
        const child = spawnSync(process.execPath, ["-e", BUMP, path], { encoding: "utf8" });
        assert.equal(child.status, 0, child.stderr);
      },
    ],
  ];
  const cause = "certified blobs not recorded (the state store has a newer or unknown schema)";
  for (const [how, bump] of bumps) {
    const path = v4(`bump-${how}.sqlite`);
    const ports = { writer: lineageWriter(path, {}), observe: () => (bump(path), [blob]) };
    const got = certifyRound(clean, { ...ports, nowMs: () => 2 });
    assert.ok(got.kind === "warning" && got.message.startsWith(cause), `${how} ${got.kind}`);
    assert.deepEqual(certifiedRefs(path), [], how);
  }
});

void test("a store error whose text throws is a fixed cause, never a throw (r1 F3)", () => {
  const { cwd, base, head } = pr("start-throwing");
  const stateDb = v4("start-throwing.sqlite");
  const hostile = Object.defineProperty(new Error(), "message", {
    get: () => {
      throw new PyValueError("MARKER\n\u001b[31m");
    },
  });
  const { exec, prepare } = sqlite;
  const start = () => lineageStart(stateDb, {}, git(cwd))(rowOf("topic", base, head));
  const failing: [string, () => void, string][] = [
    [
      "open",
      () =>
        (sqlite.exec = () => {
          throw hostile;
        }),
      "the state store cannot be opened",
    ],
    [
      "read",
      () =>
        (sqlite.prepare = function (this: Connection, sql: string) {
          if (sql.includes("pr_lineage")) throw hostile;
          return prepare.call(this, sql);
        }),
      "the state store failed",
    ],
  ];
  for (const [stage, patch, cause] of failing) {
    patch();
    try {
      assert.deepEqual(start(), { notice: `${NOTICE} (${cause})` }, stage);
    } finally {
      Object.assign(sqlite, { exec, prepare });
    }
  }
  // The writer reads a failure's class inside a try: a value whose class cannot be read refuses.
  const unreadable = new Proxy(new Error(), {
    getPrototypeOf: () => {
      throw hostile;
    },
  });
  sqlite.exec = () => {
    throw unreadable;
  };
  let reason = "threw"; // Caught here: the runner cannot report a value it cannot inspect.
  try {
    reason = reasonOf(lineageWriter(stateDb, {}));
  } catch {
    // Stays "threw".
  } finally {
    sqlite.exec = exec;
  }
  assert.equal(reason, "state-store-unavailable");
});
