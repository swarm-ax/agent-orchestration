// Q21 against Python: the attempt marker, target lock and executable attempt names, the markers'
// read, write and clear, `bounded_file_lock`, `save_queued_receipt`, `_reported_queue_status` and the
// path helpers. A seeded run of 4,000 operations goes to the real Python helpers on a temp tree and
// to the TypeScript port on an identical tree; every outcome, printed line and the tree must match.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { test } from "node:test";

import { Defer } from "../../review/report-text.ts";
import type { LandArgs } from "../command.ts";
import {
  attemptMarkerPath,
  attemptPath,
  boundedLock,
  clearAttemptMarker,
  githubMarkerPath,
  isDict,
  isList,
  nodeStateFiles,
  PyFloat,
  pyJoin,
  pyJsonLoads,
  PyKeyError,
  pyNormpath,
  PyOSError,
  pySplit,
  PyTimeoutError,
  PyTypeError,
  PyValueError,
  readAttemptMarker,
  reportedQueueStatus,
  saveQueuedReceipt,
  targetLockPath,
  validGithubMarker,
  writeAttemptMarker,
} from "./entry.ts";
import type { Locks, PyJson, PyObject } from "./entry.ts";
import { generator } from "./gh-harness.process.test.ts";
import { python, release, setup, tree, untemp } from "./markers-harness.process.test.ts";
import type { Op, Outcome } from "./markers-harness.process.test.ts";

/** A decoded value as plain JSON, so both sides' outcomes compare structurally. */
function plain(value: PyJson | undefined): unknown {
  if (value instanceof PyFloat) return value.value;
  if (isList(value)) return value.map(plain);
  if (isDict(value)) return Object.fromEntries([...value].map(([key, item]) => [key, plain(item)]));
  return value ?? null;
}

const kind = (error: unknown): string =>
  error instanceof PyTimeoutError
    ? "TimeoutError"
    : error instanceof PyOSError
      ? "OSError"
      : error instanceof PyKeyError
        ? "KeyError"
        : error instanceof PyTypeError
          ? "TypeError"
          : error instanceof PyValueError
            ? "ValueError"
            : `unexpected ${String(error)}`;

/** The operations whose OS and encoding errors carry a reproducible message (temp names aside). */
const MESSAGES = new Set([
  "target_lock",
  "marker_path",
  "github_marker_path",
  "clear_marker",
  "bounded",
  "makedirs",
  "write_marker",
]);

/** The OS error texts the port names itself, as `[Errno N] <text>: 'path'`. */
const KNOWN = [
  "Permission denied",
  "File exists",
  "Is a directory",
  "Too many levels of symbolic links",
  "File name too long",
  "No such file or directory",
  "Not a directory",
].map((known) => `] ${known}: `);

/** An outcome with its message kept only where both sides can reproduce it. */
function comparable(name: unknown, outcome: unknown): unknown {
  if (!Array.isArray(outcome) || outcome[0] !== "raise") return outcome;
  const kept = ["OSError", "TimeoutError", "ValueError"].includes(String(outcome[1]));
  const message = kept && MESSAGES.has(String(name)) ? untemp(String(outcome[2])) : "";
  return [outcome[0], outcome[1], message, outcome[3]];
}

/** Fake locks and clock that replay the scripted `tryLock` results and clock readings. */
function scripted(script: boolean[], readings: number[]) {
  const calls: unknown[] = [];
  const sleeps: number[] = [];
  const locks: Locks = {
    lock: (path, work) => {
      calls.push([path, true]);
      return work();
    },
    tryLock: (path, work) => {
      calls.push([path, false]);
      return script.shift() === true ? { value: work() } : undefined;
    },
  };
  const clock = {
    monotonic: () => readings.shift() ?? Number.NaN,
    sleep: (s: number) => sleeps.push(s),
  };
  return { calls, sleeps, locks, clock };
}

const text = (value: PyJson | undefined): string => (typeof value === "string" ? value : "");
const obj = (value: PyJson | undefined): PyObject => (isDict(value) ? value : new Map());

/** The TypeScript side of every operation; `env` persists across operations as `os.environ` does. */
function typescript(ops: readonly (readonly PyJson[])[], cwd: string): (Outcome | "deferred")[] {
  const env: Record<string, string | undefined> = { HOME: cwd };
  const files = nodeStateFiles(cwd);
  const context = { env, cwd };
  const setEnv = (values: PyJson | undefined) => {
    for (const [key, value] of obj(values))
      env[key] = typeof value === "string" ? value : undefined;
  };
  const run: Record<string, (...args: PyJson[]) => unknown> = {
    target_lock: (ledger, target) => targetLockPath(files, text(ledger), target ?? null),
    marker_path: (ledger, ...key) => attemptMarkerPath(files, text(ledger), key),
    github_marker_path: (fields, values, current) => {
      setEnv(values);
      return githubMarkerPath(files, plain(fields) as LandArgs, obj(current), context);
    },
    attempt_path: (values, receipt, current) => {
      setEnv(values);
      return attemptPath(files, text(receipt), obj(current), env);
    },
    read_marker: (path) => plain(readAttemptMarker(files, text(path))),
    write_marker: (path, payload) => {
      writeAttemptMarker(files, text(path), obj(payload));
      return null;
    },
    clear_marker: (path) => {
      clearAttemptMarker(files, text(path));
      return null;
    },
    reported: (current, result) => reportedQueueStatus(obj(current), result ?? null),
    valid: (marker, saved) => validGithubMarker(marker ?? null, obj(saved)),
    bounded: (script, clock, deadline) => {
      const fake = scripted(plain(script) as boolean[], plain(clock) as number[]);
      const limit = deadline === null ? undefined : Number(plain(deadline));
      boundedLock(fake.locks, fake.clock, "held.lock", limit, () => fake.calls.push("work"));
      return [fake.calls, fake.sleeps];
    },
    split: (path) => pySplit(text(path)),
    join: (a, b) => pyJoin(text(a), text(b)),
    normpath: (path) => pyNormpath(text(path)),
    abspath: (path) => files.abspath(text(path)),
    realpath: (path) => files.realpath(text(path)),
    makedirs: (path) => {
      files.makedirs(text(path));
      return null;
    },
  };
  return ops.map(([name, ...args]) => {
    if (name === "setup") {
      setup(cwd, text(args[0]), ...args.slice(1).map(plain));
      return ["setup"];
    }
    const lines: string[] = [];
    try {
      if (name === "save") {
        const [values, receipt, decision, enqueued, merge] = args;
        setEnv(values);
        const out = (line: string) => lines.push(line + "\n");
        const saved = saveQueuedReceipt(
          files,
          out,
          text(receipt),
          obj(decision),
          enqueued,
          merge,
          env,
        );
        return ["ok", saved, lines.join("")];
      }
      return ["ok", plain(run[text(name)]?.(...args) as PyJson), lines.join("")];
    } catch (error) {
      if (error instanceof Defer) return "deferred";
      return ["raise", kind(error), (error as Error).message, lines.join("")];
    }
  });
}

/** Plain JSON, as the operations carry it to both sides. */
type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

const SHA = "a".repeat(40);
const SHA64 = "b".repeat(64);
const TARGETS: Json[] = [
  "github.com/o/r#12",
  "o/r#1",
  "",
  "ünï#3",
  "\ud800x",
  "a\udfff\ud800",
  "x\udc00y",
  12,
  null,
];
const LEDGERS = [
  "state/ledger.jsonl",
  "link/ledger.jsonl",
  "abs/ledger.jsonl",
  "up/ledger.jsonl",
  "dangling/ledger.jsonl",
  "state/../other/ledger.jsonl",
  "link/../other/ledger.jsonl",
  "deep/a/b/ledger.jsonl",
  "file/x/ledger.jsonl",
  "ro/sub/ledger.jsonl",
  "./state//ledger.jsonl",
  "~/state/ledger.jsonl",
  "ledger.jsonl",
];
const MARKERS = ["state/m1.json", "link/m2.json", "state/../other/m3.json", "up/m4.json"];
const BROKEN = [
  "state/dir.json",
  "ro/m5.json",
  "missing/m6.json",
  "file/m7.json",
  "loop/m8.json",
  `${"n".repeat(300)}.json`,
  "",
];
const RAW = [
  '{"state": "pending", "target": "github.com/o/r#12", "base_ref": "main", "head": "' +
    SHA +
    '", "operation": "queue"}',
  '{"state": "admitted", "target": "o/r#1", "base_ref": "main", "head": "' +
    SHA +
    '", "operation": "queue"}',
  "[1, 2]",
  "null",
  "7",
  "{",
  "\ufeff{}",
  '{"a": NaN, "b": Infinity, "a": 2}',
  '{"f": 1e400, "g": -0.0, "h": 1.0}',
  '\r\n{"x": [1, 2, {"y": null}]}\r\n',
  "[".repeat(40) + "]".repeat(40),
];
const STATES: Json[] = ["pending", "admitted", "queued", null, true, 1];
const REASONS: Json[] = [null, "", "  ", "\u3000", "\u0085", "\ufeff", "\u200b", "x", 3];
const SHAS: Json[] = [SHA, SHA64, SHA.toUpperCase(), "abc", null, 40, [SHA], `${SHA}\n`];
const KEYS = ["state", "target", "z", "Z", "é", "\uffff", "𝒳", "a b", "_", "a"];
const NAMES = [
  ".",
  "a",
  "state",
  "link",
  "up",
  "abs",
  "two",
  "dangling",
  "file",
  "ro",
  "missing",
  "dir.json",
];

/** Paths where `posixpath` keeps or drops slashes and dots in its own ways. */
const EDGES = ["", ".", "..", "../../a", "a/../../b", "/..", "//a//b/", "///a", "a/", "/", "//"];

/** A seeded mix of every operation over a tree with symlinks, a file as a parent, a missing
 * directory, a directory without write access and a directory at a file's path. */
function operations(gen: ReturnType<typeof generator>, root: string): Op[] {
  const name = basename(root);
  const ops: Op[] = [
    ["setup", "mkdir", "state/dir.json"],
    ["setup", "mkdir", "other"],
    ["setup", "mkdir", "ro"],
    ["setup", "raw", "file", ""],
    ["setup", "symlink", "state", "link"],
    ["setup", "symlink", `${root}/state`, "abs"],
    ["setup", "symlink", "missing-target", "dangling"],
    ["setup", "symlink", `../${name}/state`, "up"],
    ["setup", "symlink", "state/dir.json", "two"],
    ["setup", "symlink", "loop", "loop"],
    ["setup", "chmod", "ro", "320"],
  ];
  const value = (depth = 0): Json =>
    gen.pick<() => Json>([
      () => gen.pick(STATES),
      () => gen.pick(TARGETS),
      () => Math.floor(gen.next() * 100) - 50,
      () => Math.floor(gen.next() * 400) / 8,
      () => (depth > 2 ? null : [value(depth + 1), value(depth + 1)]),
      () => (depth > 2 ? null : dict(depth + 1)),
    ])();
  const dict = (depth = 0): Record<string, Json> =>
    Object.fromEntries(KEYS.filter(() => gen.next() < 0.4).map((key) => [key, value(depth)]));
  const current = (): Record<string, Json> => {
    const full: Record<string, Json> = { target: gen.pick(TARGETS), base_ref: "main", head: SHA };
    if (gen.next() < 0.05) delete full[gen.pick(["target", "base_ref", "head"])];
    return full;
  };
  const marker = () => ({
    state: gen.pick(STATES),
    target: gen.pick(["github.com/o/r#12", "o/r#1"]),
    base_ref: gen.pick(["main", "dev"]),
    head: gen.pick([SHA, SHA64]),
    operation: gen.pick(["queue", "merge"]),
    ...dict(1),
  });
  const home = () => ({ HOME: gen.pick([root, `${root}/`, `${root}//`]) });
  // Any path for the pure helpers and `realpath`; `makedirs` only writes below the tree.
  const steps = (names: string[]) =>
    Array.from({ length: 1 + Math.floor(gen.next() * 4) }, () => gen.pick(names)).join(
      gen.pick(["/", "/", "//"]),
    ) + gen.pick(["", "", "/"]);
  const path = () =>
    gen.next() < 0.2
      ? gen.pick(EDGES)
      : gen.pick(["", "", "/", "//", "///"]) + steps([...NAMES, "", ".."]);
  const builders: (() => Op)[] = [
    () => ["target_lock", gen.pick(LEDGERS), gen.pick(TARGETS)],
    () => ["marker_path", gen.pick(LEDGERS), "github", gen.pick(TARGETS), "main", SHA, "queue"],
    () => [
      "github_marker_path",
      gen.pick([
        { adapter: "github" },
        { adapter: "github", ledger: gen.pick(LEDGERS) },
        { adapter: "x", assets: "cfg/assets.yaml" },
      ]),
      gen.pick([
        home(),
        {
          AGENT_ORCHESTRATION_ASSETS: gen.pick([
            "state/a.yaml",
            "",
            `${root}/abs/a.yaml`,
            "two/../a.yaml",
          ]),
        },
        { AGENT_ORCHESTRATION_ASSETS: null },
      ]),
      current(),
    ],
    () => [
      "attempt_path",
      home(),
      gen.pick(["state/r.json", "link/r.json", "~/state/r.json", "missing/r.json"]),
      current(),
    ],
    () => ["setup", "raw", gen.pick(MARKERS), Buffer.from(gen.pick(RAW)).toString("base64")],
    // Bad UTF-8 inside a string: Python's strict read refuses what a lenient decode would accept.
    () => [
      "setup",
      "raw",
      gen.pick(MARKERS),
      Buffer.from('{"a": "\xff"}', "latin1").toString("base64"),
    ],
    () => ["read_marker", gen.pick([...MARKERS, ...BROKEN])],
    () => ["write_marker", gen.pick(gen.next() < 0.8 ? MARKERS : BROKEN), marker()],
    () => ["clear_marker", gen.pick([...MARKERS, ...BROKEN])],
    () => [
      "save",
      home(),
      gen.pick(["state/receipt.json", "link/receipt.json", "~/state/r2.json", ...BROKEN]),
      { version: 1, decision: gen.pick(["land", "queued"]), head: SHA, queue: true, ...dict(1) },
      gen.pick<Json>([
        null,
        "",
        "2026-12-22T00:00:00Z",
        0,
        7,
        false,
        true,
        [],
        [1],
        {},
        { a: 1 },
        0.5,
      ]),
      gen.pick<Json>([null, "", SHA, 0]),
    ],
    () => [
      "reported",
      current(),
      gen.pick<() => Json>([
        () => null,
        () => "pending",
        () => [1],
        () => ({
          status: gen.pick<Json>([
            "pending",
            "not admitted",
            "removed",
            "merged",
            "queued",
            null,
            1,
          ]),
          reason: gen.pick(REASONS),
          sha: gen.pick(SHAS),
          ...(gen.next() < 0.3 ? { head: gen.pick<Json>([SHA, SHA64, 1, true]) } : {}),
          ...(gen.next() < 0.3 ? { base_ref: gen.pick<Json>(["main", "dev", null]) } : {}),
        }),
      ])(),
    ],
    () => ["valid", gen.pick<Json>([marker(), null, [1], "x", marker()]), current()],
    () => {
      const fails = Math.floor(gen.next() * 4);
      const script = [...Array.from({ length: fails }, () => false), true];
      const readings = Array.from(
        { length: fails + 1 },
        (_, at) => 1 + at * gen.pick([0.01, 0.03, 0.07]),
      );
      return ["bounded", script, readings, gen.pick<Json>([null, 1, 1.05, 1.1, 1.2, 0.9])];
    },
    () => ["split", path()],
    () => ["join", path(), path()],
    () => ["normpath", path()],
    () => ["abspath", path()],
    () => ["realpath", path()],
    () => ["makedirs", gen.next() < 0.05 ? "" : steps(NAMES)],
  ];
  for (let op = 0; op < 4000; op++) ops.push(gen.pick(builders)());
  return ops;
}

void test("4,000 seeded state-file operations match Python's outcomes, output and tree (Q21)", (t) => {
  const parent = mkdtempSync(join(resolve(tmpdir()), "ao-markers-"));
  try {
    const root = join(parent, "root");
    const ops = operations(generator(617_96), root);
    const fresh = () => {
      release(root);
      setup(parent, "mkdir", root);
    };
    fresh();
    const printed = pyJsonLoads(python(ops, root));
    const expected = isList(printed) ? printed : [];
    const pythonTree = tree(root);
    fresh();
    const parsed = pyJsonLoads(JSON.stringify(ops));
    const actual = typescript(isList(parsed) ? (parsed as PyJson[][]) : [], root);
    const typescriptTree = tree(root);
    let deferred = 0;
    const seen = new Map<string, number>();
    for (const [index, outcome] of actual.entries()) {
      const name = ops[index]?.[0];
      if (outcome === "deferred") {
        // The port defers only an OS error whose text it does not know (another platform's errno).
        const theirs = plain(expected[index]);
        const known =
          Array.isArray(theirs) && KNOWN.some((errno) => String(theirs[2]).includes(errno));
        assert.ok(!known, `op ${index} deferred: ${JSON.stringify(ops[index])}`);
        deferred += 1;
        continue;
      }
      const want = comparable(name, plain(expected[index]));
      assert.deepEqual(
        comparable(name, outcome),
        want,
        `op ${index}: ${JSON.stringify(ops[index])}`,
      );
      const key = `${String(ops[index]?.[0])}:${String(outcome[0])}${outcome[0] === "raise" ? String(outcome[1]) : ""}`;
      seen.set(key, (seen.get(key) ?? 0) + 1);
    }
    assert.deepEqual(typescriptTree, pythonTree);
    assert.ok(deferred < ops.length * 0.05, `deferred ${deferred}`);
    t.diagnostic(
      `deferred ${deferred}; ${JSON.stringify([...seen].sort(([a], [b]) => (a < b ? -1 : 1)))}`,
    );
    // Every operation succeeds somewhere, and the failing ones also fail as Python fails.
    for (const outcome of [
      "target_lock:ok",
      "target_lock:raiseOSError",
      "target_lock:raiseValueError",
      "github_marker_path:raiseKeyError",
      "read_marker:ok",
      "write_marker:raiseOSError",
      "clear_marker:raiseOSError",
      "save:ok",
      "reported:raiseKeyError",
      "bounded:raiseTimeoutError",
      "makedirs:ok",
      "makedirs:raiseOSError",
    ])
      assert.ok(seen.has(outcome), outcome);
  } finally {
    release(parent);
  }
});
