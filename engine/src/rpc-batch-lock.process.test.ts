import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import process from "node:process";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { LEDGER_LOCK } from "./commands/ledger/store.ts";
import { holdLockDb } from "./commands/shared/lock-db.ts";
import {
  assertBlocked,
  assertRefused,
  DEFER,
  files,
  log,
  makeBox,
  nodeHook,
  query,
  reset,
  runAll,
  runPython,
  runTs,
  showIds,
  type Box,
  type Prepare,
  type Reply,
} from "./rpc-parity.fixture.ts";

// A batch with a row is handed on or refused before it takes an id, and before SQLite opens the
// writers' lock: opening a damaged one recovers it, which changes it or removes its journal.

const lockOf = ({ ledger }: Box): string => ledger + LEDGER_LOCK;
const codes = (reply: string): unknown[] =>
  (JSON.parse(reply) as Reply[]).map(({ id, error }) => [id, error?.code]);
const severity = query(1, "severity");

const beside =
  (suffix: string, text = "bad".repeat(300)): Prepare =>
  (box) =>
    fs.writeFileSync(lockOf(box) + suffix, text, { mode: 0o600 });
const all =
  (...steps: Prepare[]): Prepare =>
  (box) => {
    for (const prepare of steps) prepare(box);
  };
const intact: Prepare = (box) => holdLockDb(lockOf(box)).release();
const byPython: Prepare = (box) => {
  runPython(box, log(1));
  fs.rmSync(box.ledger);
};
/** The intact lock with these bytes in place of its own. */
const patched =
  (...bytes: [at: number, value: number][]): Prepare =>
  (box) => {
    intact(box);
    const file = fs.readFileSync(lockOf(box));
    for (const [at, value] of bytes) file[at] = value;
    fs.writeFileSync(lockOf(box), file);
  };
const GUARD = "PRAGMA user_version=1; CREATE TABLE guard(id INTEGER PRIMARY KEY CHECK(id=1));";
const database =
  (sql: string): Prepare =>
  (box) => {
    fs.writeFileSync(lockOf(box), "", { mode: 0o600 });
    const db = new DatabaseSync(lockOf(box));
    db.exec(sql);
    db.close();
  };
/** A writer that died in a transaction: SQLite rolls its pages back when it next opens the file. */
const interrupted: Prepare = (box) => {
  fs.writeFileSync(lockOf(box), "", { mode: 0o600 });
  const code = `const { DatabaseSync } = require("node:sqlite");
const db = new DatabaseSync(process.argv[1]);
db.exec(${JSON.stringify(GUARD)} + "PRAGMA cache_size=1; BEGIN; INSERT INTO guard VALUES(1);" +
  "CREATE TABLE spill(x BLOB); INSERT INTO spill VALUES(zeroblob(100000))");
process.kill(process.pid, "SIGKILL");`;
  spawnSync(process.execPath, ["-e", code, lockOf(box)]);
  assert.ok(fs.existsSync(lockOf(box) + "-journal"));
  assert.ok(fs.statSync(lockOf(box)).size > 8192);
};
const unguardedWal = database("PRAGMA journal_mode=WAL;" + GUARD);

const closed: Record<string, Prepare> = {
  empty: beside("", ""),
  corrupt: beside(""),
  "corrupt, with a journal": all(beside(""), beside("-journal")),
  "interrupted before its guard row": interrupted,
  "without a guard row": database(GUARD),
  "without a guard row, in WAL mode": unguardedWal,
  "in WAL mode": database("PRAGMA journal_mode=WAL;" + GUARD + "INSERT INTO guard VALUES(1)"),
  "of another version": patched([63, 2]),
  "with another guard row": patched([8189, 2]),
  "of another length": patched([28, 1]),
  "with a reserved byte set": patched([91, 1]),
  "intact, with a journal": all(intact, beside("-journal")),
  "intact, with a WAL file": all(intact, beside("-wal", "")),
  "intact, with a shared memory file": all(intact, beside("-shm")),
  "absent, with a journal": beside("-journal"),
  "absent, with a WAL file": beside("-wal"),
  "absent, with a shared memory file": beside("-shm", ""),
};

void test("a batch with a row never opens a ledger lock that is not as both engines make it", (t) => {
  const boxes = Object.entries(closed).map(([name, prepare]) => {
    const box = makeBox(t);
    reset(box, prepare);
    return { name, box, before: files(box.root, true) };
  });
  const batches = [
    [severity, log(2)],
    [query(1, "history", "--last", "1"), log(2)],
    [log(1), log(2)],
  ];
  const cases = boxes.flatMap(({ name, box }) => batches.map((batch) => ({ name, box, batch })));
  const vetoed = ({ box, batch }: (typeof cases)[number]) =>
    [{ ...box, env: { ...box.env, AO_ALLOW_PYTHON: "0" } }, batch] as const;
  const open = runAll(
    cases.map(({ box, batch }) => [box, batch]),
    { node: showIds },
  );
  for (const [at, { name }] of cases.entries()) assert.equal(open.replies[at] + "\n", DEFER, name);
  const refused = [
    runAll(cases.map(vetoed), { node: showIds }),
    runAll(
      cases.map(({ box, batch }) => [box, batch]),
      { node: showIds, veto: "process" },
    ),
  ];
  for (const { replies } of refused)
    for (const [at, { name }] of cases.entries()) assertRefused(replies[at] ?? "", [1, 2], name);
  assert.deepEqual(
    [open, ...refused].map(({ stderr }) => stderr),
    ["", "", ""],
  );
  for (const { name, box, before } of boxes) assert.deepEqual(files(box.root, true), before, name);
  // Python answers each of them: the query, and the row or that its lock cannot be used.
  const python = runAll(
    boxes.map(({ box }) => [box, batches[0]]),
    { engine: "python" },
  );
  for (const [at, { name }] of boxes.entries()) {
    const [first, second] = codes(python.replies[at] ?? "");
    assert.deepEqual(first, [1, undefined], name);
    assert.ok([undefined, -32000].includes((second as [number, number?])[1]), name);
  }
});

void test("a batch runs with an absent or intact ledger lock, and takes one id for each row", (t) => {
  const open: Record<string, Prepare> = {
    absent: () => {},
    intact,
    "made by Python": byPython,
    // Every commit moves SQLite's change counters, and each build writes its own version.
    "with other counters": patched([27, 9], [95, 9], [98, 1]),
  };
  const boxes = Object.entries(open).map(([name, prepare]) => {
    const box = makeBox(t);
    reset(box, prepare);
    const lock = fs.existsSync(lockOf(box)) ? fs.readFileSync(lockOf(box)) : undefined;
    return { name, box, lock };
  });
  const run = runAll(
    boxes.map(({ box }) => [box, [severity, log(2), log(3)]]),
    { node: showIds, veto: "process" },
  );
  assert.equal(run.stderr, "id\n".repeat(2 * boxes.length));
  for (const [at, { name, box, lock }] of boxes.entries()) {
    const ids = [1, 2, 3].map((id) => [id, undefined]);
    assert.deepEqual(codes(run.replies[at] ?? ""), ids, name);
    const after = fs.readFileSync(lockOf(box));
    if (lock !== undefined) assert.deepEqual(after, lock, name);
  }
  // Negative control: a row sent alone still opens a lock that SQLite can use or initialize.
  for (const name of ["empty", "in WAL mode"]) {
    const box = makeBox(t);
    reset(box, closed[name] ?? intact);
    assert.ok(runTs(box, log(1)).stdout.includes('"status":0'), name);
  }
});

void test("a batch that finds its lock busy is handed on without an id or a change", async (t) => {
  const box = makeBox(t);
  const holder = spawn(
    process.execPath,
    [
      "-e",
      `process.stdin.once("data", (path) => {
  const db = new (require("node:sqlite").DatabaseSync)(String(path));
  db.exec("BEGIN IMMEDIATE");
  console.log("held");
}).resume();`,
    ],
    { stdio: ["pipe", "pipe", "inherit"] },
  );
  t.after(() => holder.kill("SIGKILL"));
  reset(box, intact);
  holder.stdin.write(lockOf(box));
  await once(holder.stdout, "data");
  // The 30 seconds that a writer waits pass at once.
  const hurry =
    "const now = performance.now.bind(performance); performance.now = () => now() * 1e4;";
  assertBlocked(box, undefined, [severity, log(2)], [1, 2], { node: nodeHook(hurry) });
});

const hook = (code: string) =>
  nodeHook(`import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const { lstatSync, openSync, readFileSync } = fs;
${code}
syncBuiltinESMExports();`);

void test("a rollup that appears before the lock is taken stops the batch without an id", (t) => {
  const box = makeBox(t);
  const lock = JSON.stringify(lockOf(box));
  const rollup = JSON.stringify(box.ledger + ".rollup.json");
  // Only the last look at the lock before it is taken asks for exact times.
  const late = hook(`fs.lstatSync = (path, options) => {
  if (path === ${lock} && options.bigint) fs.writeFileSync(${rollup}, "{}");
  return lstatSync(path, options);
};`);
  for (const veto of [undefined, "context"] as const) {
    reset(box, intact);
    const run = runTs(box, [severity, log(2)], {
      node: [...late, ...showIds],
      ...(veto && { veto }),
    });
    assert.equal(run.stderr, "");
    if (veto === undefined) assert.equal(run.stdout, DEFER);
    else assertRefused(run.stdout, [1, 2]);
    assert.ok(fs.existsSync(box.ledger + ".rollup.json"));
    assert.ok(!fs.existsSync(box.ledger));
  }
});

void test("a batch that changed the lock is never handed on, whoever broke it", (t) => {
  const [box, other] = [makeBox(t), makeBox(t)];
  const lock = JSON.stringify(lockOf(box));
  const ledger = JSON.stringify(box.ledger);
  reset(other, unguardedWal);
  const events: Record<string, [Prepare, string[]]> = {
    // The row makes the lock, and then finds no plain ledger.
    "the ledger becomes a folder": [
      () => {},
      hook(`fs.openSync = (path, ...rest) => {
  const fd = openSync(path, ...rest);
  if (path === ${lock}) fs.mkdirSync(${ledger});
  return fd;
};`),
    ],
    // SQLite removes the journal of a lock that was damaged after the check read it.
    "the lock is damaged": [
      intact,
      hook(`fs.readFileSync = (path, ...rest) => {
  const bytes = readFileSync(path, ...rest);
  if (path === ${lock})
    for (const suffix of ["", "-journal"])
      fs.writeFileSync(path + suffix, "bad".repeat(300), { mode: 0o600 });
  return bytes;
};`),
    ],
    // SQLite takes the lock out of WAL mode, and then finds no guard row in it.
    "the lock is replaced": [
      intact,
      hook(`fs.readFileSync = (path, ...rest) => {
  const bytes = readFileSync(path, ...rest);
  if (path === ${lock}) fs.copyFileSync(${JSON.stringify(lockOf(other))}, path);
  return bytes;
};`),
    ],
  };
  for (const [name, [prepare, node]] of Object.entries(events))
    for (const veto of [undefined, "context"] as const) {
      reset(box, prepare);
      const run = runTs(box, [severity, log(2)], {
        node: [...node, ...showIds],
        ...(veto && { veto }),
      });
      assert.deepEqual(
        [run.stderr, codes(run.stdout)],
        [
          "",
          [
            [1, undefined],
            [2, -32603],
          ],
        ],
        name,
      );
      assert.ok(run.stdout.includes("action: check history before retrying"), name);
      assert.ok(!fs.existsSync(lockOf(box) + "-journal"), name);
    }
});
