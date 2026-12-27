// #617 twin replay T1: the comparison of one call's Python and engine runs, each over its own copy
// that started equal: exit code, stdout and stderr, and every path either side touched, each text
// as the normalizer reads it. Given Python's second run, only a mark is excused, where the engine
// shows it as that run does, the first run otherwise, and all three runs hold one of the same unit;
// minted ids only as the whole run of them that Python's second run showed. Anything else Python's
// two runs leave otherwise still differs, a final newline, an empty text and a line end included.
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
      mkdirSync(join(root, "config"));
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
  const moded = (text: string, mode: number) => ({ write: put("plans/p.tick.json", text, mode) });
  assert.deepEqual(compare(moded("{}", 0o600), moded("[]", 0o644)), [
    { where: "tree", path: "plans/p.tick.json", what: "mode" },
    { where: "tree", path: "plans/p.tick.json", what: "content", line: 1 },
  ]);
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

/** `compare` with Python's second run, `again`. */
const twice = (python: Run, engine: Run, again: Run, window = WINDOW as typeof WINDOW | null) =>
  compare(python, engine, window, new Set(), again);
const line = (text: string): Run => ({ stdout: `${text}\n` });
const STDOUT = [{ where: "stdout", line: 1 }];

void test("with Python's second run, what its two runs leave otherwise still differs", () => {
  const token = (value: string) => ({ stdout: `held\n${value}\nend\n` });
  const kept = (text: string) => ({ write: put("plans/kept", text) });
  const bytes = (last: number) => ({ write: put("plans/kept", new Uint8Array([0xff, last])) });
  const moded = (mode: number) => ({ write: put("plans/kept", "a\n", mode) });
  const dir: Write = (root) => {
    mkdirSync(join(root, "plans", "kept"));
  };
  const edit = { write: put("plans/p.md", "# Q\n") };
  const drop: Write = (root) => {
    rmSync(join(root, "plans", "p.md"));
  };
  const rows: [string, Run, Run, Run][] = [
    ["a line", token("a"), token("b"), token("c")],
    ["a line of stderr", { stderr: "a\n" }, { stderr: "b\n" }, { stderr: "c\n" }],
    ["an exit", { exit: 0 }, { exit: 1 }, { exit: 1 }],
    ["a line of a file", kept("a\n"), kept("b\n"), kept("c\n")],
    ["bytes", bytes(1), bytes(2), bytes(3)],
    ["a mode", moded(0o600), moded(0o644), moded(0o640)],
    ["a kind", kept(""), { write: dir }, { write: dir }],
    ["a path only one of Python's runs touched", kept(""), {}, {}],
    ["a file only one of Python's runs changed", edit, {}, {}],
    ["a path one of Python's runs removed", { write: drop }, {}, edit],
    ["a file the second run left a folder", kept("a\n"), kept("b\n"), { write: dir }],
  ];
  for (const [what, python, engine, again] of rows) {
    const alone = compare(python, engine);
    assert.notDeepEqual(alone, [], what);
    assert.deepEqual(twice(python, engine, again), alone, what);
  }
});

/** Python's `json.dumps` of a flat object with its default separators. */
const pyJson = (value: Record<string, unknown>): string =>
  `{${Object.entries(value)
    .map(([key, item]) => `${JSON.stringify(key)}: ${JSON.stringify(item)}`)
    .join(", ")}}\n`;

void test("with Python's second run, a JSON field, key or kind its two runs leave otherwise differs", () => {
  const lease = (token: string) => `{"owner":"t-1","state":"held","token":"${token}"}\n`;
  const at = "plans/lease.json";
  const kept = (token: string) => ({ write: put(at, lease(token)), stdout: lease(token) });
  assert.deepEqual(twice(kept("aa"), kept("cc"), kept("bb"), null), [
    ...STDOUT,
    { where: "tree", path: at, what: "content", line: 1 },
  ]);
  const times = { acquired_at: NOW, expires_at: "2026-12-24T11:00:00+00:00", owner: "t-1" };
  const turn = "operator-turn.json";
  const file = (digest: string) => ({
    write: put(turn, pyJson({ ...times, token_sha256: digest })),
  });
  assert.deepEqual(twice(file("a".repeat(64)), file("c".repeat(64)), file("b".repeat(64))), [
    { where: "tree", path: turn, what: "content", line: 1 },
  ]);
  const later = new Date(START + 700).toISOString();
  const view = (token: string, acquired = NOW) => ({
    stdout: pyJson({ ...times, acquired_at: acquired, state: "held", token }),
  });
  assert.deepEqual(twice(view("aa"), view("cc", later), view("bb")), STDOUT, "a token");
  const rows = [
    ['{"n":1,"t":"x"}', '{"n":1,"t":"z"}', '{"n":1}'],
    ['[1,"x"]', "[2]", '[1,"y",3]'],
    ["tok aa", "broken", "tok bb"],
    ["tok aa", '{"a":1}', "tok bb"],
    ['"aa"', '"cc"', '"bb"'],
    ['{"n":1}', '{"n":1,"t":"z"}', '{"n":1,"t":"y"}'],
    ['{"t":"x"}', '{"t":"z"}', '{"t":"y"}'],
    ['{"t":"x"}', '{"t":0}', '{"t":null}'],
    [`{"${U1}":1,"t":"aa"}`, `{"${U3}":1,"t":"cc"}`, `{"${U2}":1,"t":"bb"}`],
  ] as const;
  for (const [one, two, three] of rows)
    assert.deepEqual(twice(line(one), line(two), line(three), null), STDOUT, `${one} ${two}`);
});

void test("with Python's second run, only a mark the engine shows as one of Python's runs is excused", () => {
  const at = ".worktrees-ab.json";
  const summary = (time: string) => ({
    write: put(at, `{"repo":"ab","at":${time},"min_idle_hours":24,"count":0,"eligible":[]}\n`),
  });
  const s = START / 1000;
  const seconds = (fraction: string) => summary(`${s}.${fraction}`);
  const [first, steady] = [seconds("12345"), seconds("234567")];
  const content = [{ where: "tree", path: at, what: "content", line: 1 }];
  const broken = { write: put(at, '{"broken":true}\n') };
  assert.deepEqual(twice(first, broken, steady), content, "broken");
  const others = ["5", `"${NOW}"`, `"${s}.34567"`, '"broken"', '{"shown":"x"}'];
  for (const text of [...others, String(START + 500), `-${s}.5`])
    assert.deepEqual(twice(first, summary(text), steady), content, text);
  assert.deepEqual(twice(first, seconds("5"), steady), content, "its own time");
  assert.deepEqual(twice(first, seconds("654321"), steady), [], "the second run's precision");
  const [early, later] = [summary(`${START + 100}.5`), summary(`${START + 300}.25`)];
  assert.deepEqual(twice(early, seconds("5"), later), content, "seconds");
  assert.deepEqual(twice(early, summary("5"), later), content, "out of it");
  assert.deepEqual(twice(early, summary(`${START + 500}.75`), later), [], "its milliseconds");
  assert.deepEqual(twice(early, summary(`${START + 500}.125`), later), content, "its own ms");
  const json = (one: string, two: string, three: string) =>
    twice(line(one), line(two), line(three));
  const iso = (fraction: string, zone = "+00:00") => `at 2026-12-24T10:00:00${fraction}${zone}`;
  const differ = [
    ["a time as a string", `{"at":${s}.12345}`, `{"at":"${s}.34567"}`, `{"at":${s}.234567}`],
    ["a time out of the window", `{"at":[${s}.12345]}`, '{"at":[5]}', `{"at":[${s}.234567]}`],
    ["a number for a string", `{"at":"${s}.12345"}`, `{"at":${s}.5}`, `{"at":"${s}.234567"}`],
    ["the mark's own text", `{"at":${s}.12345}`, '{"at":<now:s6>}', `{"at":${s}.234567}`],
    ["a time at its own precision", `at ${s}.12345`, `at ${s}.5`, `at ${s}.234567`],
    ["a time at a third precision", `at ${s}.12345`, `at ${s}.1234`, `at ${s}.234567`],
    ["a time at milliseconds' precision", `at ${s}.12345`, `at ${s}.123`, `at ${s}.234567`],
    ["an ISO time at its own precision", iso(".123456"), iso(".200"), iso("")],
    [
      "one precision",
      `{"at":${s}.123456,"t":"a"}`,
      `{"at":${s}.5,"t":"a"}`,
      `{"at":${s}.234567,"t":"b"}`,
    ],
    [
      "one precision, as found",
      `{"at":${s}.123456,"t":"a"}`,
      `{"at":${s}.5,"t":"c"}`,
      `{"at":${s}.234567,"t":"b"}`,
    ],
    [
      "a pid as a time",
      `{"pid":1001,"t":"a"}`,
      `{"pid":${START + 500},"t":"a"}`,
      `{"pid":1002,"t":"b"}`,
    ],
    [
      "a pid as a time, as found",
      `{"pid":1001,"t":"a"}`,
      `{"pid":${START + 500},"t":"c"}`,
      `{"pid":1002,"t":"b"}`,
    ],
    ["a pid of -1", '{"pid":1001}', '{"pid":-1}', '{"pid":1002}'],
    ["a pid of 1.5", '{"pid":1001}', '{"pid":1.5}', '{"pid":1002}'],
    ["a mark the second run lacks", `at ${s}.12345`, `at ${s}.5`, "at noon"],
    ["an ISO time in another zone", iso(".123456"), iso(".200", "Z"), iso("")],
  ] as const;
  for (const [what, one, two, three] of differ)
    assert.deepEqual(json(one, two, three), STDOUT, what);
  const excused = [
    ["a time at the second run's precision", `at ${s}.12345`, `at ${s}.654321`, `at ${s}.234567`],
    ["a time at the first run's precision", `at ${s}.12345`, `at ${s}.12345`, `at ${s}.234567`],
    ["an ISO time as the second run", iso(".123456"), iso(""), iso("")],
    ["ids numbered otherwise", `${U1} ${U2}`, `${U3} ${U3}`, `${U4} ${U4}`],
    ["pids", '{"pid":1001,"t":"a"}', '{"pid":1002,"t":"a"}', '{"pid":1003,"t":"a"}'],
    ["keys the call made", `{"${U1}":1}`, `{"${U3}":1}`, `{"${U2}":1}`],
  ] as const;
  for (const [what, one, two, three] of excused) assert.deepEqual(json(one, two, three), [], what);
  const found = compare(line(`a=${U1}`), line(`a=${U2}`), null, new Set([U1, U2]), line(`a=${U2}`));
  assert.deepEqual(found, STDOUT, "ids the call found");
});

void test("with Python's second run unlike its first but for how its marks show, none is excused", () => {
  const s = START / 1000;
  const at = (fraction: string, run: Run = {}): Run => ({
    ...run,
    stdout: `at ${s}.${fraction}\n`,
  });
  const [first, engine] = [at("123456"), at("5")];
  assert.deepEqual(twice(first, engine, at("1")), [], "a second run alike but for its marks");
  assert.deepEqual(
    twice(
      first,
      engine,
      at("1", { write: put("config/ledger.jsonl.selection-cache.json", "data") }),
    ),
    [],
  );
  const kept = (text: string | Uint8Array, mode?: number) => ({
    write: put("plans/kept", text, mode),
  });
  const filed = (run: Run) => [at("123456", run), at("5", run)] as const;
  const dir: Write = (root) => {
    mkdirSync(join(root, "plans", "kept"));
  };
  const drop: Write = (root) => {
    rmSync(join(root, "plans", "p.md"));
  };
  const iso = `${new Date(START + 250).toISOString().slice(0, -1)}+00:00`;
  const rows: [string, Run, Run, Run][] = [
    ["an exit", first, engine, at("1", { exit: 1 })],
    ["an exit and a literal", first, engine, { stdout: `error at ${s}.1\n`, exit: 1 }],
    ["a literal", first, engine, { stdout: `error at ${s}.1\n` }],
    ["stderr", first, engine, at("1", { stderr: "warned\n" })],
    ["a file only the second run wrote", first, engine, at("1", kept("a\n"))],
    ["a file only the second run removed", first, engine, at("1", { write: drop })],
    ["a file the second run lacks", ...filed(kept("a\n")), at("1")],
    ["a file the second run kept", ...filed({ write: drop }), at("1")],
    ["a mode", ...filed(kept("a\n", 0o600)), at("1", kept("a\n", 0o644))],
    ["bytes", ...filed(kept(new Uint8Array([0xff, 1]))), at("1", kept(new Uint8Array([0xff, 2])))],
    ["a literal of a file", ...filed(kept("a\n")), at("1", kept("b\n"))],
    ["a folder", ...filed(kept("a\n")), at("1", { write: dir })],
  ];
  for (const [what, python, other, again] of rows)
    assert.deepEqual(twice(python, other, again), STDOUT, what);
  // A, B and C stand for one time at 6, 1 and 1 decimals, D and E for others at 2, M for one in
  // milliseconds, I for an ISO time and U for an id; each row's texts are Python's first run, the
  // engine's and Python's second run.
  const times = { A: `${s}.123456`, B: `${s}.5`, C: `${s}.1`, D: `${s}.25`, E: `${s}.75` };
  const shown = { ...times, M: `${START}.5`, I: iso, U: U1 } as Record<string, string>;
  const fill = (text: string) => line(text.replaceAll(/[A-Z]/gu, (k) => shown[k] ?? k));
  const marked = (one: string, two: string, three: string) =>
    twice(fill(one), fill(two), fill(three));
  const misplaced = [
    ["a mark for a literal", "at A by x", "at B by x", "at C by U"],
    ["a mark of another unit", "A D", "B D", "C I"],
    ["a mark of another unit where the engine differs", "at A", "at B", "at M"],
    ["a mark more at the end", "at A x", "at B x", "at C x\nD"],
    ["a mark fewer at the end", "at A x\nD", "at B x\nD", "at C x"],
    ["a mark more that shifts the rest", "at A then D", "at B then D", "at C C then D"],
    ["a mark fewer that shifts the rest", "at A A then D", "at B B then D", "at C then D"],
    ["a second mark shown alike", "A D", "B B", "C D"],
    ["a mark only the engine shows otherwise", "D A", "D B", "C A"],
  ] as const;
  for (const [what, one, two, three] of misplaced)
    assert.deepEqual(marked(one, two, three), STDOUT, what);
  assert.deepEqual(marked("A D", "B D", "C E"), [], "marks Python's two runs show otherwise");
});

void test("a JSON pid is hidden only as an integer without leading zeros", () => {
  assert.deepEqual(compare(line('{"pid":4242}'), line('{"pid":0}')), []);
  for (const other of ["007", "-1", "1.5", "1e3", '"007"'])
    assert.deepEqual(compare(line('{"pid":4242}'), line(`{"pid":${other}}`)), STDOUT, other);
});

void test("with Python's second run, a final newline, an empty text and a line end still count", () => {
  const out = (stdout: string) => ({ stdout });
  const rows = [
    ["held\ntok-aa", "held", "held\ntok-bb", 1],
    ["held\ntok-aa\n", "held\n", "held\ntok-bb\n", 2],
    ["held\ntok-aa", "held", "held", 1],
    ["held\ntok-aa", "held\n", "held\ntok-bb", 2],
    ["held\r\ntok-aa", "held\r\n", "held\r\ntok-bb", 2],
    ["a\nb\ntok-aa", "a\nb\n", "a\nb\ntok-bb", 3],
    ["tok-aa", "", "tok-bb", 1],
    ["held\ntok-aa\n", "held\n\n", "held\ntok-bb\n", 2],
    ["held\n", "held", "held\n", 1],
    ["tok-aa\n", "tok-cc", "tok-bb\n", 1],
    ["held\r\n", "held\n", "held\r\n", 1],
    [`held\n${U1}\ntok-aa`, `held\n${U2}\ntok-cc`, `held\n${U3}\ntok-bb`, 3],
    ["held\n", `held\n${U2}`, "held\n", 2],
    [`held\n${U1}`, "held\n", `held\n${U3}`, 2],
  ] as const;
  for (const [one, two, three, at] of rows)
    assert.deepEqual(
      twice(out(one), out(two), out(three), null),
      [{ where: "stdout", line: at }],
      JSON.stringify([one, two]),
    );
  const kept = (text: string) => ({ write: put("plans/kept", text) });
  assert.deepEqual(
    twice(kept("tok-aa"), kept(""), kept("tok-bb"), null),
    [{ where: "tree", path: "plans/kept", what: "content", line: 1 }],
    "an empty file",
  );
});

void test("with Python's second run, the engine's file of another kind of bytes differs", () => {
  const at = "plans/p.state";
  const stamped = (ms: number) => ({ write: put(at, `t ${new Date(START + ms).toISOString()}\n`) });
  const bytes = { write: put(at, new Uint8Array([0xff, 0xfe])) };
  const other = { write: put(at, new Uint8Array([0xff, 0xfd])) };
  const content = [{ where: "tree", path: at, what: "content" }];
  assert.deepEqual(twice(stamped(100), bytes, stamped(300)), content);
  assert.deepEqual(twice(bytes, stamped(100), other), content);
  assert.deepEqual(twice(stamped(100), bytes, other), content, "Python's runs differ in kind");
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
  const [one, two] = [
    files(`id=${U1}\n`, `x=${U3} y=${U1}\n`),
    files(`id=${U2}\n`, `x=${U4} y=${U5}\n`),
  ];
  const lacking = { write: put("plans/b.txt", `x=${U6} y=${U7}\n`) };
  assert.deepEqual(compare(one, two, null, new Set(), lacking), [
    { where: "tree", path: "plans/b.txt", what: "content", line: 1 },
  ]);
  const b = "plans/b.txt";
  const [shown, other] = [
    side(`${U1}\n`, b, `x=${U3} y=${U1}\n`),
    side(`${U2}\n`, b, `x=${U4} y=${U5}\n`),
  ];
  const silent = side("none\n", b, `x=${U6} y=${U7}\n`);
  assert.deepEqual(
    compare(shown, other, null, new Set(), silent),
    content(b),
    "an id stdout showed",
  );
  const again = side(`${U8}\n`, out, ran(U5));
  const reused = compare(first, side(`${U1}\n`, out, ran(U1)), null, new Set(), again);
  assert.deepEqual(reused, content(out), "an id both sides show alike, reused in a file");
});

void test("with Python's second run, minted ids are excused only as the whole run one Python run showed", () => {
  // Each side mints U1 to U4 in stdout (<id#1> to <id#4>), then shows them in a file in some order.
  const ids = [U1, U2, U3, U4];
  const run = (...order: number[]): Run => ({
    stdout: `${ids.join(" ")}\n`,
    write: put("plans/out.txt", `${order.map((k) => ids[k - 1]).join(" ")}\n`),
  });
  const content = [{ where: "tree", path: "plans/out.txt", what: "content", line: 1 }];
  const rows = [
    [[2, 1], [1, 2], [1, 2], []],
    [[2, 1], [1, 2], [2, 1], []],
    [[2, 1], [1, 2], [1, 1], content],
    [[2, 1], [1, 2], [2, 2], content],
    [[1, 2, 3], [2, 1, 3], [1, 3, 2], content],
    [[1, 2, 3], [2, 1, 3], [2, 2, 3], content],
    [[1, 2, 3, 4], [2, 1, 4, 3], [2, 1, 4, 3], []],
    [[1, 2, 3, 4], [2, 1, 4, 3], [1, 2, 4, 3], content],
  ] as const;
  for (const [one, three, two, expected] of rows)
    assert.deepEqual(twice(run(...one), run(...two), run(...three), null), expected, two.join(","));
  const across = (stdout: string, file: string): Run => ({
    stdout: `${stdout}\n`,
    write: put("plans/out.txt", `${file}\n`),
  });
  const [mine, kept] = [across(`${U1} ${U2}`, U1), across(`${U3} ${U3}`, U4)];
  assert.deepEqual(twice(mine, across(`${U5} ${U5}`, U6), kept, null), [], "the second run's");
  const mixed = twice(mine, across(`${U5} ${U5}`, U5), kept, null);
  assert.deepEqual(mixed, STDOUT, "stdout as the second run, the file as the first");
});

void test("only Python can write derived ledger caches", () => {
  const cached = (path: string): Run => ({
    write: (root) => {
      writeFileSync(join(root, path), "derived");
    },
  });
  for (const suffix of [
    "selection",
    "archives.selection",
    "calibration.selection",
    "identity",
    "backlog",
    "compare",
    "model-rows",
    "model-views",
    "archives.compare",
  ]) {
    const path = `config/ledger.jsonl.${suffix}-cache.json`;
    const run = cached(path);
    assert.deepEqual(compare(run, {}), []);
    assert.deepEqual(compare(run, run), [{ where: "tree", path, what: "touched" }]);
    assert.deepEqual(compare({}, run), [{ where: "tree", path, what: "touched" }]);
  }
  assert.equal(compare(cached("config/ledger.jsonl"), {}).length, 1);
  assert.equal(compare(cached("plans/ledger.jsonl.selection-cache.json"), {}).length, 1);
});
