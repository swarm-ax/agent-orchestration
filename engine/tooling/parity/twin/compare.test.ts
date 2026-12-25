// #617 twin replay T1: the comparison of one call's Python and engine runs, each over its own copy
// that started equal: exit code, stdout and stderr by line, and every path either side touched.
// Given Python's second run, only what Python's two runs agree on is compared: a JSON line field
// by field, read before the normalizer rewrites it, where a key or a kind of value both of Python's
// runs keep must stay; and a file's kind of bytes.
import assert from "node:assert/strict";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { compareCall } from "./compare.ts";
import type { Side } from "./compare.ts";
import { snapshot } from "./tree.ts";

const START = Date.parse("2026-12-24T10:00:00Z");
const WINDOW = { start: START, end: START + 1000 };
const NOW = new Date(START + 200).toISOString();
const U1 = "0f8fad5b-d9cb-469f-a165-70867728950e";
const U2 = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
const U3 = "16fd2706-8baf-433b-82eb-8c7fada847da";
const U4 = "3b241101-e2bb-4255-8caf-4136c566a962";
const U5 = "9a2f3c4d-1e5b-4a6c-9d7e-8f0a1b2c3d4e";
const U6 = "c56a4180-65aa-42ec-a945-5fd21dec0538";
const U7 = "e4eaaaf2-d142-41e1-b3e4-080027620cdd";
const U8 = "a3bb189e-8bf9-4888-9912-ace4e6543002";

type Write = (root: string) => void;
interface Run {
  readonly write?: Write;
  readonly stdout?: string;
  readonly stderr?: string;
  readonly exit?: number;
}

/** Both sides from one starting tree, each run's writes applied to its own copy, then compared;
 *  with `again`, Python's second run on a third copy. */
function compare(
  python: Run,
  engine: Run,
  window = WINDOW as typeof WINDOW | null,
  found: ReadonlySet<string> = new Set(),
  again?: Run,
) {
  const top = mkdtempSync(join(tmpdir(), "ao-twin-compare-"));
  try {
    const side = (name: string, run: Run): Side => {
      const root = join(top, name);
      mkdirSync(join(root, "plans"), { recursive: true });
      writeFileSync(join(root, "ledger.jsonl"), '{"n":1}\n');
      writeFileSync(join(root, "plans", "p.md"), "# P\n");
      const before = snapshot(root);
      run.write?.(root);
      const out = { stdout: run.stdout ?? "", stderr: run.stderr ?? "", exit: run.exit ?? 0 };
      return { root, before, after: snapshot(root), ...out };
    };
    const steady = again === undefined ? undefined : side("re", again);
    return compareCall(side("py", python), side("ts", engine), window, found, steady);
  } finally {
    rmSync(top, { recursive: true, force: true });
  }
}

const put =
  (path: string, text: string | Uint8Array, mode?: number): Write =>
  (root) => {
    writeFileSync(join(root, path), text);
    if (mode !== undefined) chmodSync(join(root, path), mode);
  };
const both =
  (...writes: Write[]): Write =>
  (root) => {
    for (const write of writes) write(root);
  };

void test("equal runs give no difference", () => {
  const run = { write: put("plans/p.tick.json", "{}\n"), stdout: "action: none\n" };
  assert.deepEqual(compare(run, run), []);
  assert.deepEqual(compare({}, {}), []);
});

void test("the exit code, and stdout or stderr at their first differing line, differ", () => {
  assert.deepEqual(compare({ exit: 0 }, { exit: 1 }), [{ where: "exit" }]);
  assert.deepEqual(compare({ stdout: "a\nb\nc\n" }, { stdout: "a\nx\nc\n" }), [
    { where: "stdout", line: 2 },
  ]);
  assert.deepEqual(compare({ stderr: "a\n" }, { stderr: "a\nb\n" }), [
    { where: "stderr", line: 2 },
  ]);
  const lines = (last: string) => `${Array.from({ length: 1500 }, String).join("\n")}\n${last}\n`;
  assert.deepEqual(compare({ stdout: lines("a") }, { stdout: lines("b") }), [
    { where: "stdout", line: 1501 },
  ]);
});

void test("a time inside the window is hidden, one outside it is not", () => {
  const later = new Date(START + 700).toISOString();
  assert.deepEqual(compare({ stdout: `at ${NOW}\n` }, { stdout: `at ${later}\n` }), []);
  const old = new Date(START - 5000).toISOString();
  assert.deepEqual(compare({ stdout: `at ${NOW}\n` }, { stdout: `at ${old}\n` }), [
    { where: "stdout", line: 1 },
  ]);
  assert.deepEqual(compare({ stdout: `at ${NOW}\n` }, { stdout: `at ${later}\n` }, null), [
    { where: "stdout", line: 1 },
  ]);
  const shapes = (stamp: string) => ({ stdout: `at ${stamp}\n` });
  assert.deepEqual(compare(shapes("2026-12-24T10:00:00.123456+00:00"), shapes(NOW)), [
    { where: "stdout", line: 1 },
  ]);
  assert.deepEqual(compare(shapes(String(START / 1000)), shapes(String(START))), [
    { where: "stdout", line: 1 },
  ]);
});

void test("a path only one side touched differs, as does one only one side removed", () => {
  const tick = put("plans/p.tick.json", "{}\n");
  assert.deepEqual(compare({ write: tick }, {}), [
    { where: "tree", path: "plans/p.tick.json", what: "touched" },
  ]);
  const drop: Write = (root) => {
    rmSync(join(root, "plans", "p.md"));
  };
  assert.deepEqual(compare({ write: drop }, { write: put("plans/p.md", "# Q\n") }), [
    { where: "tree", path: "plans/p.md", what: "touched" },
  ]);
  assert.deepEqual(compare({ write: drop }, { write: drop }), []);
});

void test("a touched file differs by kind, by mode, and by content at its first differing line", () => {
  const dir: Write = (root) => {
    mkdirSync(join(root, "plans", "x"));
  };
  assert.deepEqual(compare({ write: put("plans/x", "") }, { write: dir }), [
    { where: "tree", path: "plans/x", what: "kind" },
  ]);
  assert.deepEqual(
    compare(
      { write: put("plans/p.tick.json", "{}", 0o600) },
      { write: put("plans/p.tick.json", "{}", 0o644) },
    ),
    [{ where: "tree", path: "plans/p.tick.json", what: "mode" }],
  );
  const rows = (last: string) => put("ledger.jsonl", `{"n":1}\n{"n":2}\n${last}\n`);
  assert.deepEqual(compare({ write: rows('{"n":3}') }, { write: rows('{"n":4}') }), [
    { where: "tree", path: "ledger.jsonl", what: "content", line: 3 },
  ]);
  const at = (stamp: string) => put("ledger.jsonl", `{"n":1}\n{"ts":"${stamp}"}\n`);
  assert.deepEqual(
    compare({ write: at(NOW) }, { write: at(new Date(START + 900).toISOString()) }),
    [],
  );
  const bom = (mark: string) => put("plans/p.tick.json", `${mark}{}\n`);
  assert.deepEqual(compare({ write: bom("\uFEFF") }, { write: bom("") }), [
    { where: "tree", path: "plans/p.tick.json", what: "content", line: 1 },
  ]);
});

void test("a lock or SQLite catalog is compared by existence and mode only; other bytes by hash", () => {
  const lock = (bytes: string, mode = 0o600) => put("plans/p.tick.json.lock.sqlite", bytes, mode);
  assert.deepEqual(compare({ write: lock("SQLite a") }, { write: lock("SQLite b") }), []);
  assert.deepEqual(compare({ write: lock("x") }, { write: lock("x", 0o644) }), [
    { where: "tree", path: "plans/p.tick.json.lock.sqlite", what: "mode" },
  ]);
  const wal = put("plans/p.tick.json.lock.sqlite-wal", "w");
  assert.deepEqual(compare({ write: both(lock("x"), wal) }, { write: lock("x") }), [
    { where: "tree", path: "plans/p.tick.json.lock.sqlite-wal", what: "touched" },
  ]);
  const notLock = (bytes: string) => put("plans/p.lockfile", bytes);
  assert.deepEqual(compare({ write: notLock("a") }, { write: notLock("b") }), [
    { where: "tree", path: "plans/p.lockfile", what: "content", line: 1 },
  ]);
  const wals = (bytes: string) => both(lock("x"), put("plans/p.tick.json.lock.sqlite-wal", bytes));
  assert.deepEqual(compare({ write: wals("a") }, { write: wals("b") }), []);
  const binary = (last: number) => put("plans/b.bin", new Uint8Array([0xff, 0xfe, last]));
  assert.deepEqual(compare({ write: binary(1) }, { write: binary(2) }), [
    { where: "tree", path: "plans/b.bin", what: "content" },
  ]);
  assert.deepEqual(compare({ write: binary(1) }, { write: binary(1) }), []);
  for (const suffix of ["", "-wal", "-shm"]) {
    const catalog = (bytes: string) => put(`plans/p.catalog.sqlite${suffix}`, bytes);
    assert.deepEqual(compare({ write: catalog("a") }, { write: catalog("b") }), [], suffix);
  }
});

void test("UUIDs the call made match by their order across stdout and files, not by value", () => {
  const ids = (out: string, file: string): Run => ({
    stdout: `${out}\n`,
    write: put("plans/p.tick.json", `{"run": "${file}"}\n`),
  });
  assert.deepEqual(compare(ids(U1, U1), ids(U2, U2)), []);
  assert.deepEqual(compare(ids(U1, U1), ids(U2, U3)), [
    { where: "tree", path: "plans/p.tick.json", what: "content", line: 1 },
  ]);
  assert.deepEqual(compare({ stdout: `${U1} ${U2}\n` }, { stdout: `${U3} ${U3}\n` }), [
    { where: "stdout", line: 1 },
  ]);
});

void test("UUIDs the call found match by value, so swapped ones differ", () => {
  const swap = [{ stdout: `a=${U1} b=${U2}\n` }, { stdout: `a=${U2} b=${U1}\n` }] as const;
  assert.deepEqual(compare(...swap, WINDOW, new Set([U1, U2])), [{ where: "stdout", line: 1 }]);
  assert.deepEqual(compare(...swap), [], "made in the call, they match by order");
  const ids = new Set([U1, U2]);
  assert.deepEqual(compare(swap[0], swap[0], WINDOW, ids), [], "both sides keep found ids");
});

void test("a path one side only re-timed differs, from either side", () => {
  const retime: Write = (root) => {
    utimesSync(join(root, "plans", "p.md"), 1, 2);
  };
  const touchedOnly = [{ where: "tree", path: "plans/p.md", what: "touched" }];
  assert.deepEqual(compare({ write: retime }, {}), touchedOnly);
  assert.deepEqual(compare({}, { write: retime }), touchedOnly);
  assert.deepEqual(compare({ write: retime }, { write: retime }), []);
});

void test("folders both sides added match; links match by their target", () => {
  const dir: Write = (root) => {
    mkdirSync(join(root, "plans", "x"));
  };
  assert.deepEqual(compare({ write: dir }, { write: dir }), []);
  const link =
    (target: string): Write =>
    (root) => {
      symlinkSync(target, join(root, "plans", "l"));
    };
  assert.deepEqual(compare({ write: link("p.md") }, { write: link("p.md") }), []);
  assert.deepEqual(compare({ write: link("p.md") }, { write: link("q.md") }), [
    { where: "tree", path: "plans/l", what: "content" },
  ]);
});

void test("with Python's second run, what Python's two runs leave otherwise is not compared", () => {
  const twice = (python: Run, engine: Run, again: Run) =>
    compare(python, engine, WINDOW, new Set(), again);
  const token = (value: string, last = "end") => ({ stdout: `held\n${value}\n${last}\n` });
  assert.deepEqual(twice(token("a"), token("b"), token("c")), [], "a line Python does not repeat");
  assert.deepEqual(
    twice(token("a"), token("b", "other"), token("c")),
    [{ where: "stdout", line: 3 }],
    "a later line Python repeats still counts",
  );
  assert.deepEqual(twice(token("a"), token("b"), token("a")), [{ where: "stdout", line: 2 }]);
  assert.deepEqual(twice({ stderr: "a\n" }, { stderr: "b\n" }, { stderr: "c\n" }), []);
  assert.deepEqual(
    twice({ exit: 0 }, { exit: 1 }, { exit: 1 }),
    [],
    "an exit Python does not repeat",
  );
  assert.deepEqual(twice({ exit: 0 }, { exit: 1 }, { exit: 0 }), [{ where: "exit" }]);
  const kept = (text: string) => ({ write: put("plans/kept", text) });
  assert.deepEqual(twice(kept("a\n"), kept("b\n"), kept("c\n")), [], "a line of a file");
  assert.deepEqual(twice(kept("a\nx\n"), kept("b\ny\n"), kept("c\nx\n")), [
    { where: "tree", path: "plans/kept", what: "content", line: 2 },
  ]);
  const bytes = (last: number) => ({ write: put("plans/kept", new Uint8Array([0xff, last])) });
  assert.deepEqual(twice(bytes(1), bytes(2), bytes(3)), [], "bytes Python does not repeat");
  assert.deepEqual(twice(bytes(1), bytes(2), bytes(1)), [
    { where: "tree", path: "plans/kept", what: "content" },
  ]);
  const moded = (mode: number) => ({ write: put("plans/kept", "a\n", mode) });
  assert.deepEqual(twice(moded(0o600), moded(0o644), moded(0o640)), [], "a mode");
  assert.deepEqual(twice(moded(0o600), moded(0o644), moded(0o600)), [
    { where: "tree", path: "plans/kept", what: "mode" },
  ]);
  const dir = {
    write: (root: string) => {
      mkdirSync(join(root, "plans", "kept"));
    },
  };
  assert.deepEqual(twice(kept(""), dir, dir), [], "a kind");
  assert.deepEqual(twice(kept(""), dir, kept("")), [
    { where: "tree", path: "plans/kept", what: "kind" },
  ]);
  assert.deepEqual(twice(kept(""), {}, {}), [], "a path only one of Python's runs touched");
  assert.deepEqual(twice(kept(""), {}, kept("")), [
    { where: "tree", path: "plans/kept", what: "touched" },
  ]);
  const edit = { write: put("plans/p.md", "# Q\n") };
  assert.deepEqual(twice(edit, {}, {}), [], "a file only one of Python's runs changed");
  assert.deepEqual(twice(edit, {}, edit), [{ where: "tree", path: "plans/p.md", what: "touched" }]);
  const drop = {
    write: (root: string) => {
      rmSync(join(root, "plans", "p.md"));
    },
  };
  assert.deepEqual(
    twice(drop, {}, { write: put("plans/p.md", "# Q\n") }),
    [],
    "a path one of Python's runs removed and the other kept",
  );
  assert.deepEqual(twice(drop, {}, drop), [{ where: "tree", path: "plans/p.md", what: "touched" }]);
});

void test("with Python's second run, a JSON line is compared field by field where they agree", () => {
  const lease = (token: string) => `{"owner":"t-1","state":"held","token":"${token}"}\n`;
  const at = "plans/lease.json";
  const kept = (token: string) => ({ write: put(at, lease(token)), stdout: lease(token) });
  const broken = { write: put(at, '{"broken":true}\n'), stdout: '{"broken":true}\n' };
  const tree = { where: "tree", path: at, what: "content", line: 1 } as const;
  const [first, steady] = [kept("aa"), kept("bb")];
  assert.deepEqual(compare(first, broken, null, new Set(), steady), [
    { where: "stdout", line: 1 },
    tree,
  ]);
  assert.deepEqual(compare(first, kept("cc"), null, new Set(), steady), [], "only the token");
  const extra = (line: string) => ({ stdout: `${line}\n` });
  const json = (one: string, two: string, three: string) =>
    compare(extra(one), extra(two), null, new Set(), extra(three));
  assert.deepEqual(
    json('{"a":{"n":1,"t":"x"}}', '{"a":{"n":2,"t":"z"}}', '{"a":{"n":1,"t":"y"}}'),
    [{ where: "stdout", line: 1 }],
  );
  assert.deepEqual(json('{"n":1,"t":"x"}', '{"n":1,"t":"z","more":1}', '{"n":1,"t":"y"}'), [
    { where: "stdout", line: 1 },
  ]);
  assert.deepEqual(
    json('{"n":1,"t":"x"}', '{"n":1,"t":"z"}', '{"n":1}'),
    [],
    "a key one run lacks",
  );
  assert.deepEqual(json('[1,"x"]', '[2,"z"]', '[1,"y"]'), [{ where: "stdout", line: 1 }]);
  assert.deepEqual(json('[1,"x"]', '[1,"z",3]', '[1,"y"]'), [{ where: "stdout", line: 1 }]);
  assert.deepEqual(json('[1,"x"]', "[2]", '[1,"y",3]'), [], "arrays of another length");
  assert.deepEqual(json('{"n":1,"t":"x"}', "[1]", '{"n":1,"t":"y"}'), [
    { where: "stdout", line: 1 },
  ]);
  assert.deepEqual(json("tok aa", "broken", "tok bb"), [], "a line that is not JSON");
  assert.deepEqual(json("tok aa", '{"a":1}', "tok bb"), [], "JSON only from the engine");
  assert.deepEqual(json('"aa"', '"cc"', '"bb"'), [], "a JSON scalar the two runs differ on");
  assert.deepEqual(json('"aa"', "broken", '"bb"'), [{ where: "stdout", line: 1 }], "not JSON");
  assert.deepEqual(json('{"n":1}', '{"n":1,"t":"z"}', '{"n":1,"t":"y"}'), [], "a key one run has");
  assert.deepEqual(json('[1,"x"]', '"ab"', '[1,"y"]'), [{ where: "stdout", line: 1 }], "no array");
});

/** Python's `json.dumps` of a flat object with its default separators. */
const pyJson = (value: Record<string, unknown>): string =>
  `{${Object.entries(value)
    .map(([key, item]) => `${JSON.stringify(key)}: ${JSON.stringify(item)}`)
    .join(", ")}}\n`;

void test("with Python's second run, a key or a kind of value both its runs keep must stay", () => {
  const times = { acquired_at: NOW, expires_at: "2026-12-24T11:00:00+00:00" };
  const at = "operator-turn.json";
  const file = (digest?: string | null) => ({
    write: put(
      at,
      pyJson({
        ...times,
        fingerprint: "f1",
        operation: "deploy",
        owner: "t-1",
        ...(digest === undefined ? {} : { token_sha256: digest }),
      }),
    ),
  });
  const [aa, bb, cc] = ["a", "b", "c"].map((digit) => digit.repeat(64));
  const content = [{ where: "tree", path: at, what: "content", line: 1 }];
  assert.deepEqual(compare(file(aa), file(), WINDOW, new Set(), file(bb)), content, "no digest");
  assert.deepEqual(compare(file(aa), file(null), WINDOW, new Set(), file(bb)), content, "null");
  assert.deepEqual(compare(file(aa), file(cc), WINDOW, new Set(), file(bb)), [], "another digest");
  const view = (token?: string, acquired = NOW) => ({
    stdout: pyJson({
      ...times,
      acquired_at: acquired,
      decision: "action: run work",
      owner: "t-1",
      state: "held",
      ...(token === undefined ? {} : { token }),
    }),
  });
  assert.deepEqual(compare(view("aa"), view(), WINDOW, new Set(), view("bb")), [
    { where: "stdout", line: 1 },
  ]);
  const later = new Date(START + 700).toISOString();
  assert.deepEqual(compare(view("aa"), view("cc", later), WINDOW, new Set(), view("bb")), []);
  const line = (text: string) => ({ stdout: `${text}\n` });
  const json = (one: string, two: string, three: string) =>
    compare(line(one), line(two), null, new Set(), line(three));
  assert.deepEqual(
    json('{"toString":"a","n":1}', '{"n":1}', '{"toString":"b","n":1}'),
    [{ where: "stdout", line: 1 }],
    "a key named as one every object inherits",
  );
  for (const other of ["0", "{}", "[]", "null", "true"])
    assert.deepEqual(
      json('{"t":"x"}', `{"t":${other}}`, '{"t":"y"}'),
      [{ where: "stdout", line: 1 }],
      `a value of another kind: ${other}`,
    );
  assert.deepEqual(json('{"t":"x"}', '{"t":"z"}', '{"t":"y"}'), [], "a value of the same kind");
  assert.deepEqual(json('{"t":"x"}', '{"t":0}', '{"t":null}'), [], "Python's runs differ in kind");
  assert.deepEqual(
    json('{"t":"x","n":1}', '{"n":1}', '{"t":null,"n":1}'),
    [{ where: "stdout", line: 1 }],
    "a key both of Python's runs hold, in two kinds",
  );
  assert.deepEqual(
    json('{"__proto__":{"x":1},"t":"a"}', '{"t":"c"}', '{"__proto__":{"y":1},"t":"b"}'),
    [{ where: "stdout", line: 1 }],
    "a key every object inherits, held by both of Python's runs",
  );
  assert.deepEqual(json('{"t":{"a":1}}', '{"t":null}', '{"t":{"a":2}}'), [
    { where: "stdout", line: 1 },
  ]);
});

void test("with Python's second run, a JSON line the normalizer rewrites is compared by field", () => {
  const at = ".worktrees-ab.json";
  const summary = (time: string) => ({
    write: put(at, `{"repo":"ab","at":${time},"min_idle_hours":24,"count":0,"eligible":[]}\n`),
  });
  const seconds = (fraction: string) => summary(`${START / 1000}.${fraction}`);
  const [first, steady] = [seconds("12345"), seconds("234567")];
  const content = [{ where: "tree", path: at, what: "content", line: 1 }];
  const broken = { write: put(at, '{"broken":true}\n') };
  assert.deepEqual(compare(first, broken, WINDOW, new Set(), steady), content, "broken");
  assert.deepEqual(compare(first, summary("5"), WINDOW, new Set(), steady), content, "a time out");
  assert.deepEqual(compare(first, seconds("5"), WINDOW, new Set(), steady), [], "its own time");
  const others = [`"${NOW}"`, `"${START / 1000}.34567"`, '"broken"', '{"shown":"x"}'];
  for (const text of [...others, String(START + 500), `-${START / 1000}.5`])
    assert.deepEqual(compare(first, summary(text), WINDOW, new Set(), steady), content, text);
  const [early, later] = [summary(`${START + 100}.5`), summary(`${START + 300}.25`)];
  assert.deepEqual(compare(early, seconds("5"), WINDOW, new Set(), later), content, "seconds");
  assert.deepEqual(compare(early, summary("5"), WINDOW, new Set(), later), content, "out of it");
  const millis = summary(`${START + 500}.75`);
  assert.deepEqual(compare(early, millis, WINDOW, new Set(), later), [], "its own milliseconds");
  const lease = (pid: number, state: string, token: string) => ({
    stdout: `{"pid":${pid},"state":"${state}","token":"${token}"}\n`,
  });
  const [ours, kept] = [lease(1001, "held", "aa"), lease(1003, "held", "bb")];
  assert.deepEqual(compare(ours, lease(1002, "BROKEN", "cc"), null, new Set(), kept), [
    { where: "stdout", line: 1 },
  ]);
  assert.deepEqual(compare(ours, lease(1002, "held", "cc"), null, new Set(), kept), [], "pid");
  const same = lease(1001, "held", "bb");
  assert.deepEqual(compare(ours, lease(1002, "held", "cc"), null, new Set(), same), [], "one pid");
  for (const pid of [-1, 1.5])
    assert.deepEqual(
      compare(ours, lease(pid, "held", "cc"), null, new Set(), kept),
      [{ where: "stdout", line: 1 }],
      `a pid of ${pid}`,
    );
  const line = (text: string) => ({ stdout: `${text}\n` });
  const json = (one: string, two: string, three: string) =>
    compare(line(one), line(two), WINDOW, new Set(), line(three));
  const s = START / 1000;
  assert.deepEqual(
    json(
      `{"at":${s}.12345,"t":"aa"}`,
      `{"at":"${s}.34567","t":"cc"}`,
      `{"at":${s}.23456,"t":"bb"}`,
    ),
    [{ where: "stdout", line: 1 }],
    "a time written as a string",
  );
  assert.deepEqual(
    json(`{"at":[${s}.12345],"t":"aa"}`, '{"at":[5],"t":"cc"}', `{"at":[${s}.23456],"t":"bb"}`),
    [{ where: "stdout", line: 1 }],
    "a time out of the window in an array",
  );
  assert.deepEqual(
    json(`{"at":"${s}.12345","t":"aa"}`, `{"at":${s}.5,"t":"cc"}`, `{"at":"${s}.234567","t":"bb"}`),
    [{ where: "stdout", line: 1 }],
    "a number where Python writes a time as a string",
  );
  assert.deepEqual(
    json(
      `{"at":${s}.12345,"t":"aa"}`,
      '{"at":"<number <now:s5>>","t":"cc"}',
      `{"at":${s}.23456,"t":"bb"}`,
    ),
    [{ where: "stdout", line: 1 }],
    "a string that reads as a rewritten number",
  );
  assert.deepEqual(
    json(`{"${U1}":1,"t":"aa"}`, `{"${U3}":1,"t":"cc"}`, `{"${U2}":1,"t":"bb"}`),
    [],
    "keys the call made",
  );
});

void test("with Python's second run, a line both of Python's runs hold must stay", () => {
  const out = (stdout: string) => ({ stdout });
  const lines = (one: string, two: string, three: string) =>
    compare(out(one), out(two), null, new Set(), out(three));
  assert.deepEqual(lines("held\ntok-aa", "held", "held\ntok-bb"), [{ where: "stdout", line: 2 }]);
  assert.deepEqual(
    lines("held\ntok-aa\n", "held\n", "held\ntok-bb\n"),
    [{ where: "stdout", line: 3 }],
    "with a final newline",
  );
  assert.deepEqual(lines("held\ntok-aa", "held", "held"), [], "a line one of Python's runs lacks");
});

void test("with Python's second run, the engine's file of another kind of bytes differs", () => {
  const at = "plans/p.state";
  const stamped = (ms: number) => ({ write: put(at, `t ${new Date(START + ms).toISOString()}\n`) });
  const bytes = { write: put(at, new Uint8Array([0xff, 0xfe])) };
  const content = [{ where: "tree", path: at, what: "content" }];
  assert.deepEqual(compare(stamped(100), bytes, WINDOW, new Set(), stamped(300)), content);
  const other = { write: put(at, new Uint8Array([0xff, 0xfd])) };
  assert.deepEqual(compare(bytes, stamped(100), WINDOW, new Set(), other), content);
  assert.deepEqual(
    compare(stamped(100), bytes, WINDOW, new Set(), other),
    [],
    "Python's runs disagree",
  );
});

void test("with Python's second run, each side numbers its ids in step across what it shows", () => {
  const side = (stdout: string, path: string, text: string) => ({ stdout, write: put(path, text) });
  const out = "plans/out.txt";
  const content = (path: string) => [{ where: "tree", path, what: "content", line: 1 }];
  const ran = (id: string) => `run=${id} ok=true\n`;
  const [first, steady] = [side(`${U1}\n`, out, ran(U4)), side(`${U3}\n`, out, ran(U5))];
  assert.deepEqual(
    compare(first, side(`${U2}\n`, out, "COMPLETELY BROKEN\n"), null, new Set(), steady),
    content(out),
    "a broken file after a stdout that matches",
  );
  assert.deepEqual(compare(first, side(`${U2}\n`, out, ran(U6)), null, new Set(), steady), []);
  const json = "plans/out.json";
  const record = (id: string) => `{"run": "${id}", "ok": true}\n`;
  const [mine, kept] = [side(`${U1}\n`, json, record(U4)), side(`${U3}\n`, json, record(U5))];
  for (const id of [U2, "NOT-A-UUID"])
    assert.deepEqual(
      compare(mine, side(`${U2}\n`, json, record(id)), null, new Set(), kept),
      content(json),
      `a JSON file whose run is ${id === U2 ? "the id stdout showed" : "no id"}`,
    );
  const files = (a: string, b: string): Run => ({
    write: both(put("plans/a.txt", a), put("plans/b.txt", b)),
  });
  assert.deepEqual(
    compare(
      files(`id=${U4}\n`, ran(U7)),
      files(`id=${U6}\n`, "BROKEN\n"),
      null,
      new Set(),
      files(`id=${U5}\n`, ran(U8)),
    ),
    content("plans/b.txt"),
    "a broken file after a file that matches",
  );
});
