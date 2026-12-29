import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import {
  assertBlocked,
  DEFER,
  log,
  makeBox,
  mutate,
  nodeHook,
  query,
  reset,
  row,
  runPython,
  runTs,
  type Box,
  type Prepare,
  type Reply,
} from "./rpc-parity.fixture.ts";

// A batch with a mutation that ends in `snapshot`: TypeScript answers it only when every step
// before it reads, and it judges the snapshot before any step runs.

const nothing: Prepare = () => {};
const severity = (id: number) => query(id, "severity");
const history = (id: number) => query(id, "history", "--last", "1");
const from = (listing: string, ...rest: string[]) => ["--from", "t3", listing, ...rest];
const backlog = (id: number) =>
  query(id, "backlog", "--repo", "orchard", "--now", "2026-12-31T10:00:00Z");
const snapshot = (id: unknown, ...argv: string[]) => mutate(id, "snapshot", argv);
const saved = (id: unknown, out = "saved") => snapshot(id, ...from("page.json", "--out", out));
const write =
  (name: string, text: string, mode = 0o600): Prepare =>
  ({ cwd }) =>
    fs.writeFileSync(join(cwd, name), text, { mode });

/** Opens the working folder again, which a case may have closed, before the box is made anew. */
function again(box: Box, prepare: Prepare) {
  if (fs.existsSync(box.cwd)) fs.chmodSync(box.cwd, 0o700);
  reset(box, prepare);
}

/** Python may be blocked by the request, or by the environment of the engine itself. */
function assertLikePython(
  box: Box,
  prepare: Prepare,
  batch: unknown[],
  label: string,
  veto: "context" | "process" = "context",
) {
  again(box, prepare);
  const python = runPython(box, batch);
  for (const mode of [{}, { veto }]) {
    again(box, prepare);
    assert.deepEqual(runTs(box, batch, mode), python, label + JSON.stringify(mode));
  }
  const replies = python.stdout.trim() === "" ? [] : (JSON.parse(python.stdout) as Reply[]);
  return { ...python, states: replies.map(({ result, error }) => result?.status ?? error?.code) };
}

const session = {
  timestamp: "2026-12-31T10:00:00Z",
  type: "session_meta",
  payload: { id: "0197a111-0000-7000-8000-000000000001", cwd: "/x" },
};
const sessions: Prepare = ({ cwd }) => {
  fs.mkdirSync(join(cwd, "sessions"));
  fs.writeFileSync(join(cwd, "sessions/rollout-1.jsonl"), JSON.stringify(session) + "\n");
};
const linked: Prepare = (box) => {
  write("real", "kept")(box);
  fs.symlinkSync("real", join(box.cwd, "saved"));
};

void test("a snapshot after steps that only read is answered like Python", (t) => {
  const box = makeBox(t);
  const invalid = { jsonrpc: "2.0", id: 1, method: "mutate", params: false };
  const codex = snapshot(2, "--from", "codex", "sessions", "--out", "saved");
  const silent = { jsonrpc: "2.0", method: "query", params: { command: "severity" } };
  const cases: Record<string, [Prepare, unknown[], unknown[], file?: string]> = {
    "one read": [nothing, [severity(1), saved(2)], [0, 0], "saved 600 {"],
    "two reads": [nothing, [history(1), backlog(2), saved(3)], [0, 0, 0], "saved 600 {"],
    "a read sent as a mutation": [nothing, [mutate(1, "severity", []), saved(2)], [0, 0], "saved"],
    "to stdout": [nothing, [severity(1), snapshot(2, ...from("page.json"))], [0, 0]],
    "without an id": [nothing, [severity(1), saved(undefined)], [0], "saved 600 {"],
    "no step with an id": [nothing, [silent, saved(undefined)], [], "saved 600 {"],
    "after bad params": [nothing, [invalid, saved(2)], [-32602, 0], "saved 600 {"],
    "after a query of a writer": [
      nothing,
      [query(1, "snapshot", ...from("page.json")), saved(2)],
      [-32602, 0],
      "saved 600 {",
    ],
    "the sessions of codex": [sessions, [severity(1), codex], [0, 0], "saved 600 {"],
    "no adapter": [nothing, [severity(1), snapshot(2, "page.json")], [0, 1]],
    "no listing": [nothing, [severity(1), snapshot(2, ...from("none.json"))], [0, 1]],
    "over a file": [write("saved", "old", 0o644), [severity(1), saved(2)], [0, 0], "saved 600 {"],
    "over a link": [linked, [severity(1), saved(2)], [0, 0], "real 600 kept"],
    "over its listing": [nothing, [severity(1), saved(2, "page.json")], [0, 0], "page.json 600 {"],
  };
  for (const [name, [prepare, batch, states, file]] of Object.entries(cases)) {
    t.diagnostic(name);
    const python = assertLikePython(box, prepare, batch, name);
    assert.deepEqual(python.states, states, name);
    const made = python.files.filter((entry) => entry.startsWith("/cwd/" + (file ?? "saved")));
    assert.equal(made.length, file === undefined ? 0 : 1, name + "\n" + python.files.join("\n"));
  }
  const masked = { ...box, umask: 0o277 };
  const closed = assertLikePython(masked, nothing, [severity(1), saved(2)], "umask", "process");
  assert.ok(closed.files.some((entry) => entry.startsWith("/cwd/saved 400 ")));
});

void test("the steps before a snapshot answer from the files that it then replaces", (t) => {
  const box = makeBox(t);
  const select = { event: "select", ref: "item-7", provider: "p", model: "m" };
  const held: Prepare = ({ ledger }) =>
    fs.writeFileSync(ledger, JSON.stringify(select) + "\n", { mode: 0o600 });
  const python = assertLikePython(box, held, [history(1), saved(2, box.ledger)], "over the ledger");
  assert.deepEqual(python.states, [0, 0]);
  assert.ok(python.stdout.includes("ok: 1 ref(s)"), python.stdout);
  assert.ok(!fs.readFileSync(box.ledger, "utf8").includes("item-7"));
});

void test("a snapshot that cannot be written fails like Python and leaves no file", (t) => {
  const box = makeBox(t);
  const cases: Record<string, [Prepare, unknown]> = {
    "a missing folder": [nothing, saved(2, "none/saved")],
    "a folder in its place": [({ cwd }) => fs.mkdirSync(join(cwd, "saved")), saved(2)],
    "a closed working folder": [({ cwd }) => fs.chmodSync(cwd, 0o500), saved(2)],
  };
  for (const [name, [prepare, last]] of Object.entries(cases)) {
    again(box, prepare);
    const before = fs.readdirSync(box.cwd);
    assert.deepEqual(assertLikePython(box, prepare, [severity(1), last], name).states, [0, 1]);
    assert.deepEqual(fs.readdirSync(box.cwd), before, name);
  }
  fs.chmodSync(box.cwd, 0o700);
});

void test("a snapshot in another place, or that needs Python, writes nothing", (t) => {
  const box = makeBox(t);
  const absent = query(1, "history", "--ledger", "/dev/null");
  const nested = "[".repeat(200) + "]".repeat(200);
  const key = ["--idempotency-key", "key"];
  const cases: Record<string, [Prepare, unknown[]]> = {
    "a path that is not ASCII": [nothing, [severity(1), saved(2, "sávéd")]],
    "a path with two dots": [nothing, [severity(1), saved(2, "../cwd/saved")]],
    "an unknown option": [nothing, [severity(1), snapshot(2, ...from("page.json", "--none"))]],
    "a listing that Python reads": [write("page.json", nested), [severity(1), saved(2)]],
    "a read that needs Python": [nothing, [absent, saved(2)]],
    "a surface query": [nothing, [query(1, "surface"), saved(2)]],
    "a read after it": [nothing, [saved(1), severity(2)]],
    "another snapshot after it": [nothing, [saved(1), saved(2, "other")]],
    "a row before it": [nothing, [log(1), saved(2)]],
    "a row after it": [nothing, [saved(1), log(2)]],
    "a key": [nothing, [severity(1), snapshot(2, ...from("page.json"), "--out", "saved", ...key)]],
    "a keyed row before it": [nothing, [mutate(1, "log", [...row, ...key]), saved(2)]],
    "another command that writes": [nothing, [severity(1), mutate(2, "tick", from("page.json"))]],
    "a mutation of another command": [nothing, [severity(1), mutate(2, "policy", [])]],
  };
  for (const [name, [prepare, batch]] of Object.entries(cases)) {
    t.diagnostic(name);
    assertBlocked(box, prepare, batch, [1, 2]);
  }
  assertBlocked(box, nothing, [log(1), severity(2), saved(3)], [1, 2, 3]);
});

void test("the check ahead of a snapshot makes no file of its own", (t) => {
  const box = makeBox(t);
  const opened = nodeHook(`import fs, { writeSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const open = fs.openSync;
fs.openSync = (path, ...rest) => {
  if (String(path).includes("/.orch-")) writeSync(2, "temp\\n");
  return open(path, ...rest);
};
syncBuiltinESMExports();`);
  reset(box, nothing);
  const run = runTs(box, [severity(1), saved(2)], { node: opened });
  assert.equal(run.stderr, "temp\n");
  assert.ok(run.files.some((entry) => entry.startsWith("/cwd/saved 600 ")));
});

void test("a listing that changes after the check hands the whole batch on", (t) => {
  const box = makeBox(t);
  // The check reads the listing once. The second time, it is no longer one that is answered here.
  const swap = nodeHook(`import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const open = fs.openSync;
let reads = 0;
fs.openSync = (path, ...rest) => {
  if (String(path).endsWith("/page.json") && ++reads === 2) fs.writeFileSync(path, "[1.5]");
  return open(path, ...rest);
};
syncBuiltinESMExports();`);
  reset(box, nothing);
  const run = runTs(box, [severity(1), saved(2)], { node: swap });
  assert.deepEqual([run.stdout, run.stderr], [DEFER, ""]);
  assert.equal(fs.readFileSync(join(box.cwd, "page.json"), "utf8"), "[1.5]");
  assert.deepEqual(fs.readdirSync(box.cwd), ["page.json"]);
  reset(box, nothing);
  const blocked = runTs(box, [severity(1), saved(2)], { node: swap, veto: "context" });
  assert.deepEqual(
    (JSON.parse(blocked.stdout) as Reply[]).map(({ id, error }) => [id, error?.code]),
    [
      [1, -32000],
      [2, -32000],
    ],
  );
  assert.deepEqual(fs.readdirSync(box.cwd), ["page.json"]);
});
