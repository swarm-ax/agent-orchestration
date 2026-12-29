import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { LEDGER_LOCK } from "./commands/ledger/store.ts";
import {
  assertBlocked,
  atSecondRow,
  clock,
  DEFER,
  files,
  GIT_FIXTURE_ENV,
  log,
  makeBox,
  mutate,
  nodeHook,
  pythonHook,
  query,
  reset,
  row,
  runPython,
  runTs,
  withCheckout,
  type Box,
  type Mode,
  type Prepare,
  type Reply,
  type Run,
} from "./rpc-parity.fixture.ts";

const REFUSED = -32000;
const nothing: Prepare = () => {};
const codes = (run: Run): unknown[] =>
  (JSON.parse(run.stdout) as Reply[]).map(({ id, error }) => [id, error?.code]);
const answered = (...ids: unknown[]) => ids.map((id) => [id, undefined]);

function assertLikePython(box: Box, prepare: Prepare, batch: unknown, label: string) {
  reset(box, prepare);
  const python = runPython(box, batch);
  for (const veto of [undefined, "context", "process"] as const) {
    reset(box, prepare);
    const run = runTs(box, batch, veto === undefined ? {} : { veto });
    assert.deepEqual(run, python, `${label} ${veto ?? "open"}`);
  }
  return python;
}

const PLAN = `# Plan - p

## Current state
Owner thread: t-1

| ID | Item | State | PR / issue | Needs owner | Threads | Note | After | Updated |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| a | Alpha | pendiente |  | no |  |  |  |  |

## History
`;
const withPlan: Prepare = ({ config }) => {
  fs.mkdirSync(join(config, "plans"));
  fs.writeFileSync(join(config, "plans/p.md"), PLAN);
  const prefixes = "{pending: [pendiente], needs-owner: [te necesita], blocked: [bloqueado], ";
  fs.appendFileSync(
    join(config, "assets.yaml"),
    `  board:\n    state_prefixes: ${prefixes}in-progress: [en curso], done: [hecho]}\n`,
  );
};
const brokenLedgerLock: Prepare = ({ ledger }) =>
  fs.writeFileSync(ledger + ".write.lock.sqlite", "bad".repeat(300), { mode: 0o600 });
const ledgerDirectory: Prepare = ({ ledger }) => fs.mkdirSync(ledger);
/** A ledger that already holds a row, in a folder of this mode. */
const folder =
  (mode: number): Prepare =>
  (box) => {
    assert.ok(runPython(box, log(1)).stdout.includes('"status":0'));
    fs.chmodSync(box.config, mode);
  };
const without =
  (path: string): Prepare =>
  ({ root }) =>
    fs.rmSync(join(root, "home", path), { recursive: true });
const all =
  (...steps: Prepare[]): Prepare =>
  (box) => {
    for (const prepare of steps) prepare(box);
  };

const snapshot = (id: unknown) =>
  mutate(id, "snapshot", ["--from", "t3", "page.json", "--out", "saved"]);
const scope = (id: number) => {
  const author = "--author claude:claude-opus-5-5@high --author-role implementer";
  return mutate(id, "scope", `--base HEAD~1 --ref item-7 ${author}`.split(" "));
};
const item = (id: number) =>
  mutate(id, "item", [
    "p",
    "a",
    ..."--no-needs-owner --now 2026-12-31T10:00:00Z".split(" "),
    "--state",
    "en curso",
  ]);
const keyed = (id: unknown) => mutate(id, "log", [...row, "--idempotency-key", "key"]);
const severity = (id: number) => query(id, "severity");

void test("a batch whose later step could defer after a write is handed on whole", (t) => {
  const box = makeBox(t);
  const selected = "--event select --ref item-7 --repo orchard --provider p --model m".split(" ");
  const accented = "--event friction --ref item-7 --note n --repo huerto-ñ".split(" ");
  const cases: Record<string, [Prepare, unknown[]]> = {
    "a row decides the identity of scope": [withCheckout, [log(1), scope(2)]],
    "a row that backlog cannot read": [
      nothing,
      [mutate(1, "log", accented), query(2, "backlog", "--repo", "orchard")],
    ],
    "scope with a damaged ledger lock": [
      all(withCheckout, brokenLedgerLock),
      [snapshot(1), scope(2)],
    ],
    "scope first, with a damaged ledger lock": [
      all(withCheckout, brokenLedgerLock),
      [scope(1), snapshot(2)],
    ],
    "item in a read-only plans folder": [
      all(withPlan, ({ config }) => fs.chmodSync(join(config, "plans"), 0o500)),
      [snapshot(1), item(2)],
    ],
    "a query after a row": [nothing, [log(1), query(2, "history", "--last", "1")]],
    "a snapshot after a row": [nothing, [log(1), snapshot(2)]],
    "a row in a file that a later step reads": [nothing, [log(1, "--ledger", "page.json"), log(2)]],
    "a row of another event": [nothing, [mutate(1, "log", selected), severity(2)]],
    "a row whose event is given twice": [nothing, [log(1, "--event", "select"), severity(2)]],
    "a row for the repository of the checkout": [withCheckout, [log(1, "--repo", ""), log(2)]],
    "a key after a row": [nothing, [log(1), keyed(2)]],
    "a key before a row": [nothing, [keyed(1), log(2)]],
    "a key beside a query": [nothing, [severity(1), keyed(2)]],
  };
  for (const [name, [prepare, batch]] of Object.entries(cases)) {
    t.diagnostic(name);
    assertBlocked(box, prepare, batch, [1, 2]);
    reset(box, prepare);
    // The oracle answers the whole batch: no step is left with an internal error.
    assert.deepEqual(codes(runPython(box, batch)), answered(1, 2), name);
  }
  // A null id asks for a reply. A missing id does not.
  assertBlocked(box, nothing, [log(null), log(undefined), keyed(3)], [null, 3]);
  assertBlocked(box, nothing, [log(undefined), keyed(undefined), log(3)], [3]);
});

void test("a key beside other steps leaves a receipt store that is due for cleaning", (t) => {
  const box = makeBox(t);
  const store = join(box.config, ".idempotency");
  const receipts = () => fs.readdirSync(store).filter((name) => name.endsWith(".json"));
  // One receipt past its retention, in a store that no call has swept since.
  const due: Prepare = () => {
    const old = mutate(1, "log", [...row, "--idempotency-key", "old"]);
    assert.ok(runTs(box, old).stdout.includes('"status":0'));
    fs.rmSync(join(store, ".sweep"), { force: true });
    for (const name of receipts()) fs.utimesSync(join(store, name), 1e9, 1e9);
  };
  for (const batch of [
    [keyed(1), log(2)],
    [log(1), keyed(2)],
    [severity(1), keyed(2)],
  ]) {
    assertBlocked(box, due, batch, [1, 2]);
    assertBlocked(box, due, batch, [1, 2], { veto: "process" });
  }
  // The same call alone is not handed on: it cleans the store and writes its own receipt.
  const [old] = receipts();
  const run = runTs(box, keyed(1), { veto: "context" });
  assert.ok(run.stdout.includes('"status":0'), run.stdout);
  assert.ok(old !== undefined && !receipts().includes(old));
  assert.equal(receipts().length, 1);
});

void test("queries and then plain rows match Python in replies and written files", (t) => {
  const box: Box = makeBox(t);
  const rows = [log(1), log(2), severity(3)];
  const reads = [severity(1), query(2, "history", "--last", "1"), log(3), log(4)];
  const rotates: Prepare = ({ config }) =>
    fs.appendFileSync(join(config, "assets.yaml"), "  ledger:\n    rotate_bytes: 1\n");
  assertLikePython(box, nothing, rows, "new ledger");
  assertLikePython({ ...box, umask: 0o027 }, nothing, rows, "another umask");
  // The first row makes what the second then finds: the host id, or every folder.
  assertLikePython(box, without(".local"), rows, "no host id");
  assertLikePython(box, without(".config"), rows, "no ledger folder");
  assertLikePython(box, folder(0o700), rows, "old ledger");
  assertLikePython(box, folder(0o700), reads, "queries first");
  const rotated = assertLikePython(box, rotates, rows, "the second row rotates the ledger");
  assert.ok(rotated.files.some((name) => name.includes("ledger.jsonl.archive")));
  assertLikePython(box, nothing, [log(null), log(undefined), log("x")], "ids");
  assertLikePython(box, nothing, [log(undefined), log(undefined)], "notifications");
  // Steps whose reply is decided from their arguments run nothing.
  const invalid = { jsonrpc: "2.0", id: 2, method: "mutate", params: false };
  assertLikePython(box, nothing, [log(1), invalid, { ...log(3), method: "query" }], "bad steps");
  // The second row could have to rotate the ledger, which a read-only folder does not allow.
  assertBlocked(box, folder(0o500), rows, [1, 2, 3]);
  // The first row would make a ledger that the second cannot open.
  assertBlocked({ ...box, umask: 0o277 }, nothing, rows, [1, 2, 3]);
  // Without the search bit, no file can be made in the folder that the first row creates.
  const closed = { ...box, umask: 0o177 };
  assertBlocked(closed, without(".config"), rows, [1, 2, 3]);
  reset(closed, without(".config"));
  // Python makes the folder, answers that the rows failed, and writes none.
  const python = runPython(closed, rows);
  assert.deepEqual(codes(python), [[1, REFUSED], ...answered(2, 3)]);
  assert.ok(python.files.includes("/home/.config 600 directory"), python.files.join("\n"));
  assert.ok(!python.files.join().includes("ledger"));
});

void test("a step that cannot answer in this state stops the batch before any row", (t) => {
  const box = makeBox(t);
  const absent = query(1, "history", "--ledger", "/dev/null");
  assertBlocked(box, ledgerDirectory, [severity(1), log(2)], [1, 2]);
  assertBlocked(box, nothing, [absent, log(2)], [1, 2]);
  assertBlocked(box, nothing, [query(1, "surface", "--unknown"), log(2)], [1, 2]);
  assertBlocked(box, ({ config }) => fs.chmodSync(config, 0o500), [log(1), log(2)], [1, 2]);
  // The refusal names the step that needs Python, and says that the rest was held for it.
  const run = runTs(box, [absent, log(2)], { veto: "context" });
  const messages = (JSON.parse(run.stdout) as { error: { message: string } }[]).map(
    ({ error }) => error.message.split(";")[0],
  );
  assert.deepEqual(messages, [
    "error: step deferred to Python (history)",
    "error: batch includes a step deferred to Python (history)",
  ]);
});

/** The same box with its ledger in a folder that gives the writers' lock a path of this many bytes. */
function withLockPath(box: Box, bytes: number): Box {
  const name = "ledger.jsonl";
  const half = join(box.root, "home", "a".repeat(200));
  const used = Buffer.byteLength(join(half, "/", name + LEDGER_LOCK));
  const config = join(half, "b".repeat(bytes - used - 1));
  const assets = join(config, "assets.yaml");
  const env = { ...box.env, AGENT_ORCHESTRATION_ASSETS: assets };
  return { ...box, config, ledger: join(config, name), env };
}

void test("a row whose ledger lock cannot be taken leaves the files as they were", (t) => {
  const box = makeBox(t);
  assertBlocked(box, brokenLedgerLock, [log(1), log(2)], [1, 2]);
  // Either variable blocks Python: the one of the request, or the one of this process.
  assertBlocked(box, brokenLedgerLock, [severity(1), log(2)], [1, 2], { veto: "process" });
  // SQLite cannot open a longer lock, which would be made and left empty.
  const longest = withLockPath(box, 504);
  assert.equal(Buffer.byteLength(longest.ledger + LEDGER_LOCK), 504);
  const batch = [severity(1), log(2)];
  assertLikePython(longest, nothing, batch, "the longest lock path");
  assertBlocked(withLockPath(box, 505), nothing, batch, [1, 2]);
});

void test("a change after the first row is answered like Python or never repeated", (t) => {
  const box = makeBox(t);
  const { ledger } = box;
  const batch = [log(1), log(2), severity(3)];
  const hit = "/cwd/hits 600 hit\n";
  const both = (script: string) => {
    const mode = atSecondRow(box, script);
    reset(box, nothing);
    const python = runPython(box, batch, mode);
    const runs = (["open", "context"] as const).map((veto) => {
      reset(box, nothing);
      return runTs(box, batch, veto === "open" ? mode : { ...mode, veto });
    });
    for (const { files: seen } of [python, ...runs])
      assert.ok(seen.includes(hit), "the event runs once\n" + seen.join("\n"));
    return { python, runs };
  };
  const { python, runs } = both(`cp ${ledger} copy`);
  for (const run of runs) assert.deepEqual(run, python);
  // TypeScript cannot answer this one. The first row stays, and Python does not get the batch.
  for (const run of both(`mv ${ledger} moved && mkdir ${ledger}`).runs) {
    assert.deepEqual([run.status, run.stderr], [0, ""]);
    assert.deepEqual(codes(run), [
      [1, undefined],
      [2, -32603],
      [3, undefined],
    ]);
    assert.ok(run.stdout.includes("action: check history before retrying"));
    assert.equal(run.files.join("").split('"event":"friction"').length - 1, 1);
  }
});

void test("a batch with a row leaves no ledger cache behind", (t) => {
  const bare = makeBox(t);
  const cache = join(bare.root, "cache");
  const box: Box = { ...bare, env: { ...bare.env, XDG_CACHE_HOME: cache } };
  // Past the cache's racy-stat window, so the archive's lines may be saved.
  const mode = { node: nodeHook("const now = Date.now; Date.now = () => now() + 10_000;") };
  const archived: Prepare = ({ root, ledger }) => {
    fs.chmodSync(root, 0o700);
    fs.writeFileSync(ledger + ".archive-0000000000000001", '{"event":"friction","ref":"x"}\n');
    fs.writeFileSync(ledger, "");
  };
  // The check ahead cannot see that this lock will not open: the row defers while it runs.
  const damaged = all(archived, brokenLedgerLock);
  const now = ["--now", "2026-12-31T10:00:00Z"];
  const reads = {
    calibration: query(1, "history", "--calibration", ...now),
    backlog: mutate(1, "backlog", ["--repo", "orchard", ...now]),
  };
  for (const [name, read] of Object.entries(reads)) {
    t.diagnostic(name);
    const batch = [read, log(2)];
    for (const veto of ["context", "process"] as const)
      assertBlocked(box, damaged, batch, [1, 2], { ...mode, veto });
    reset(box, damaged);
    assert.deepEqual(codes(runPython(box, batch)), [answered(1)[0], [2, REFUSED]], name);
    // A batch that completes saves none either. Python keeps caches of its own beside the ledger.
    reset(box, archived);
    const python = runPython(box, batch);
    const kept = python.files.filter((file) => !file.includes("-cache.json "));
    reset(box, archived);
    assert.deepEqual(runTs(box, batch, mode), { ...python, files: kept }, name);
  }
  const absent = query(2, "history", "--ledger", "/dev/null");
  assertBlocked(box, archived, [reads.backlog, absent, log(3)], [1, 2, 3], mode);
  // Negative controls: without a row, or held here for a refused ref, the same queries still save it.
  const flat = log(2, "--ref", "https:-github.com-owner-repo-pull-42");
  for (const request of [
    reads.backlog,
    [reads.calibration, severity(2)],
    [reads.calibration, flat, log(3)],
  ]) {
    reset(box, archived);
    assert.ok(runTs(box, request, mode).stdout.includes('"status":0'));
    assert.ok(fs.existsSync(cache), JSON.stringify(request));
  }
});

void test("the check ahead of a batch takes no row id from the run", (t) => {
  const box = makeBox(t);
  const mode: Mode = {
    node: nodeHook(`import crypto from "node:crypto";
import { syncBuiltinESMExports } from "node:module";
let next = 0;
const id = () => "00000000-0000-4000-8000-" + String(++next).padStart(12, "0");
crypto.randomUUID = id;
globalThis.crypto.randomUUID = id;
syncBuiltinESMExports();`),
    python: pythonHook(`import itertools
count = itertools.count(1)
uuid.uuid4 = lambda: uuid.UUID("00000000-0000-4000-8000-%012d" % next(count))`),
  };
  const written = () => fs.readFileSync(box.ledger, "utf8").replaceAll(clock, "TS");
  // Without a host id, the first row makes it: that id comes before the one of the row.
  for (const [prepare, first] of [
    [nothing, 1],
    [without(".local"), 2],
  ] as const)
    for (const batch of [log(1), [log(1), severity(2)], [log(1), log(2)]]) {
      reset(box, prepare);
      const python = runPython(box, batch, mode);
      const rows = written();
      assert.ok(rows.includes(`"idempotency_key":"0000000000004000800000000000000${first}"`), rows);
      reset(box, prepare);
      assert.deepEqual(runTs(box, batch, mode), python);
      assert.equal(written(), rows);
    }
  // A row that needs Python comes after one that would make the host id, or add to an old ledger.
  const refused = [severity(1), log(2), log(3, "--component", "invalid")];
  for (const prepare of [without(".local"), folder(0o700)])
    assertBlocked(box, prepare, refused, [1, 2, 3]);
});

void test("a single request and a batch of queries keep their route", (t) => {
  const box = makeBox(t);
  assertLikePython(box, nothing, log(1), "one row");
  assertLikePython(box, nothing, [log(1)], "a batch of one row");
  // Only a row in a batch must leave room for the next one: these do not create a file.
  const written = '"status":0';
  const closed = assertLikePython(box, folder(0o500), log(1), "one row, read-only folder");
  assert.ok(closed.stdout.includes(written), closed.stdout);
  const masked = { ...box, umask: 0o277 };
  const old = (at: Box) => folder(0o700)({ ...at, umask: 0o077 });
  const hidden = assertLikePython(masked, old, log(1), "one row, closed umask");
  assert.ok(hidden.stdout.includes(written), hidden.stdout);
  assertLikePython(box, nothing, [snapshot(1)], "a batch of one snapshot");
  assertLikePython(box, nothing, [severity(1), query(2, "history", "--last", "1")], "queries");
  // These still answer that they defer, also under the veto: the caller refuses them.
  const absent = query(1, "history", "--ledger", "/dev/null");
  for (const request of [absent, [absent], [severity(2), absent]])
    for (const mode of [{}, { veto: "context" }] as const) {
      reset(box, nothing);
      assert.equal(runTs(box, request, mode).stdout, DEFER);
    }
});

void test("the command line refuses the whole batch with status 1 when Python is blocked", (t) => {
  const box = makeBox(t);
  reset(box, nothing);
  const before = files(box.root);
  const run = spawnSync(
    process.execPath,
    [new URL("./cli.ts", import.meta.url).pathname, "--rpc"],
    {
      cwd: box.cwd,
      env: { ...box.env, AO_NO_DAEMON: "1", AO_ALLOW_PYTHON: "0" },
      input: JSON.stringify([log(1), scope(2)]),
      encoding: "utf8",
      timeout: 30_000,
    },
  );
  assert.equal(run.status, 1, run.stderr);
  assert.ok(run.stdout.includes("-32000"), run.stdout);
  assert.deepEqual(files(box.root), before);
});

void test("withCheckout and GIT_FIXTURE_ENV disable git auto maintenance and gc without GIT_* in box.env", (t) => {
  const box = makeBox(t);
  assert.deepEqual(
    Object.keys(box.env).filter((key) => key.startsWith("GIT_")),
    [],
  );
  reset(box, withCheckout);
  for (const [key, expected] of [
    ["maintenance.auto", "false"],
    ["gc.auto", "0"],
  ] as const) {
    const local = spawnSync("git", ["-C", box.cwd, "config", "--local", "--get", key], {
      env: box.env,
      encoding: "utf8",
    });
    assert.equal(local.status, 0, local.stderr);
    assert.equal(local.stdout.trim(), expected, `local ${key}`);
  }
  const bare = makeBox(t);
  reset(bare, nothing);
  for (const [key, expected] of [
    ["maintenance.auto", "false"],
    ["gc.auto", "0"],
  ] as const) {
    const fromEnv = spawnSync("git", ["-C", bare.cwd, "config", "--get", key], {
      env: { ...bare.env, ...GIT_FIXTURE_ENV },
      encoding: "utf8",
    });
    assert.equal(fromEnv.status, 0, fromEnv.stderr);
    assert.equal(fromEnv.stdout.trim(), expected, `env ${key}`);
  }
});
