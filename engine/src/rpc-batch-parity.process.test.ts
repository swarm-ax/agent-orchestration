import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import {
  assertBlocked,
  atSecondRow,
  clock,
  DEFER,
  files,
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
const withCheckout: Prepare = ({ cwd }) => {
  const git = (...args: string[]) => {
    const who = ["-c", "user.name=f", "-c", "user.email=f@example.invalid"];
    const done = spawnSync("git", ["-C", cwd, ...who, ...args], { encoding: "utf8" });
    assert.equal(done.status, 0, done.stderr);
  };
  git("init", "-q", "-b", "main");
  for (const text of ["a", "b"]) {
    fs.writeFileSync(join(cwd, "f.txt"), text);
    git("add", "f.txt");
    git("commit", "-qm", text);
  }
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
    "a snapshot last": [nothing, [severity(1), snapshot(2)]],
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

void test("a row with a damaged ledger lock leaves the files as they were", (t) => {
  const box = makeBox(t);
  reset(box, brokenLedgerLock);
  const before = files(box.root);
  const batch = [severity(1), log(2)];
  const open = runTs(box, batch);
  assert.deepEqual([open.stdout, open.files], [DEFER, before]);
  // Either variable blocks Python: the one of the request, or the one of this process.
  for (const veto of ["context", "process"] as const) {
    const run = runTs(box, batch, { veto });
    assert.deepEqual(run.files, before);
    assert.deepEqual(codes(run), [
      [1, REFUSED],
      [2, REFUSED],
    ]);
  }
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

void test("a refused batch leaves no ledger cache behind", (t) => {
  const box = makeBox(t);
  const env = { ...box.env, XDG_CACHE_HOME: join(box.root, "cache") };
  // Past the cache's racy-stat window, so the archive's lines may be saved.
  const node = nodeHook("const now = Date.now; Date.now = () => now() + 10_000;");
  const prepare: Prepare = ({ root, ledger }) => {
    fs.chmodSync(root, 0o700);
    fs.writeFileSync(ledger + ".archive-0000000000000001", '{"event":"friction","ref":"x"}\n');
    fs.writeFileSync(ledger, "");
  };
  const now = "2026-12-31T10:00:00Z";
  const backlog = mutate(1, "backlog", ["--repo", "orchard", "--now", now]);
  const cached = (batch: unknown) => {
    reset(box, prepare);
    const run = runTs({ ...box, env }, batch, { veto: "context", node });
    return [run.stdout.includes('"status":0'), fs.existsSync(env.XDG_CACHE_HOME)];
  };
  const absent = query(2, "history", "--ledger", "/dev/null");
  assert.deepEqual(cached(backlog), [true, true]);
  assert.deepEqual(cached([backlog, absent, log(3)]), [false, false]);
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
  for (const batch of [log(1), [log(1), severity(2)], [log(1), log(2)]]) {
    reset(box, nothing);
    const python = runPython(box, batch, mode);
    const rows = written();
    assert.ok(rows.includes('"idempotency_key":"00000000000040008000000000000001"'), rows);
    reset(box, nothing);
    assert.deepEqual(runTs(box, batch, mode), python);
    assert.equal(written(), rows);
  }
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
