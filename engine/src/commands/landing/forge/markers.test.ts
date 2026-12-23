// Q21: land-check's state files keep Python's names, bytes and failure modes, so Python and the
// TypeScript port share one set of receipts, attempt markers and attempts. Literal names and bytes
// below come from Python (`sha256(json.dumps([...]).encode())`, `json.dumps(..., sort_keys=True)`).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";

import { Defer } from "../../review/report-text.ts";
import {
  attemptMarkerPath,
  attemptPath,
  boundedLock,
  clearAttemptMarker,
  githubMarkerPath,
  nodeStateFiles,
  PyFileExistsError,
  PyFileNotFoundError,
  pyJoin,
  pyNormpath,
  PyOSError,
  pySplit,
  PyTimeoutError,
  queueLockPath,
  readAttemptMarker,
  reportedQueueStatus,
  reviewsLockPath,
  saveQueuedReceipt,
  sortedDumps,
  targetLockPath,
  validGithubMarker,
  writeAttemptMarker,
} from "./entry.ts";
import type { Locks, PyJson } from "./entry.ts";
import { untemp } from "./markers-harness.process.test.ts";

const SHA = "a".repeat(40);
const TARGET = "github.com/o/r#12";
const LOCK = "b37fc8f7226f1284e09f34c0e9d279d4746dfaff280b05def0db2170dc23c0a7";
const MARKER = "e6958a9e4e01dcf2c7741647d632024c174e251472caac6cafb9d6980f0f2d7e";
const ATTEMPT = "645e777e270ee9ff7470e591682dcc9b905300564266356313f7bc4d57391828";

function temp(t: TestContext): string {
  const root = realpathSync(mkdtempSync(join(resolve(tmpdir()), "ao-markers-unit-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

const dict = (entries: Record<string, PyJson>): Map<string, PyJson> =>
  new Map(Object.entries(entries));
const RANGE = dict({ target: TARGET, base_ref: "main", head: SHA });

void test("the lock, marker and attempt names are Python's (Q21)", (t) => {
  const root = temp(t);
  const files = nodeStateFiles(root);
  mkdirSync(join(root, "state"));
  symlinkSync("state", join(root, "link"));
  const ledger = "link/../link/ledger.jsonl";
  assert.equal(targetLockPath(files, ledger, TARGET), `${root}/state/land.${LOCK}.lock.sqlite`);
  const key = ["github", TARGET, "main", SHA, "queue"];
  assert.equal(attemptMarkerPath(files, ledger, key), `${root}/state/land-attempt.${MARKER}.json`);
  const env = { HOME: `${root}/` };
  assert.equal(
    attemptPath(files, "~/link/r.json", RANGE, env),
    `${root}/state/r.json.queue-${ATTEMPT}`,
  );
  // The marker's directory is created as `os.makedirs` creates it; its names stay Python's.
  assert.equal(
    targetLockPath(files, "new/deep/ledger.jsonl", 12),
    `${root}/new/deep/land.${"6b51d431df5d7f141cbececcf79edf3dd861c3b4069f0b11661a3eefacbba918"}.lock.sqlite`,
  );
  assert.ok(lstatSync(join(root, "new/deep")).isDirectory());
  // `sha256(attempt.encode())` from Python names the queue lock beside the receipt.
  assert.equal(
    queueLockPath("/x/r.json.queue-0000"),
    "/x/land-queue.df04343b34296508fd138b0578200ec84bd9f9055baa1df462d6908417ea9725.lock.sqlite",
  );
});

void test("a lock path over SQLite's 504 bytes moves to the nearest ancestor where it fits", () => {
  const parts = Array.from({ length: 9 }, (_, index) => String(index).repeat(60));
  const attempt = `/${parts.join("/")}/r.json.queue-0000`;
  const lock = queueLockPath(attempt);
  const directory = pySplit(lock)[0];
  assert.ok(Buffer.byteLength(lock) <= 504, lock);
  assert.ok(attempt.startsWith(`${directory}/`), lock);
  const child = attempt.slice(0, attempt.indexOf("/", directory.length + 1));
  assert.ok(Buffer.byteLength(pyJoin(child, pySplit(lock)[1])) > 504, lock);
});

void test("a lock path of 504 bytes stays beside the receipt and one of 505 moves up", () => {
  for (const [size, beside] of [
    [504, true],
    [505, false],
  ] as const) {
    let directory = ""; // `size` bytes with `/` and the 87-byte queue lock name
    while (size - 88 - directory.length > 62) directory += `/${"d".repeat(60)}`;
    directory += `/${"e".repeat(size - 88 - directory.length - 1)}`;
    const lock = queueLockPath(`${directory}/r.json.queue-0000`);
    assert.equal(pySplit(lock)[0] === directory, beside, lock);
  }
});

void test("the reviews lock is the real ledger path and its suffix, or a hashed name where that cannot open", () => {
  const sha = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
  assert.equal(reviewsLockPath("/x/ledger.jsonl"), "/x/ledger.jsonl.reviews.lock.sqlite");
  // A lock name whose `-journal` passes 255 bytes; `flock`'s `.reviews.lock` fit up to 242.
  assert.equal(
    reviewsLockPath(`/x/${"l".repeat(227)}`),
    `/x/${"l".repeat(227)}.reviews.lock.sqlite`,
  );
  assert.equal(
    reviewsLockPath(`/x/${"l".repeat(228)}`),
    `/x/reviews.${sha(`/x/${"l".repeat(228)}`)}.lock.sqlite`,
  );
  for (const [size, beside] of [
    [504, true],
    [505, false],
  ] as const) {
    let directory = ""; // `/ledger.jsonl` and `.reviews.lock.sqlite` (33 bytes) make the lock `size` bytes
    while (size - 33 - directory.length > 62) directory += `/${"d".repeat(60)}`;
    directory += `/${"e".repeat(size - 33 - directory.length - 1)}`;
    const ledger = `${directory}/ledger.jsonl`;
    const lock = reviewsLockPath(ledger);
    assert.equal(lock === `${ledger}.reviews.lock.sqlite`, beside, lock);
    if (!beside) assert.equal(pySplit(lock)[1], `reviews.${sha(ledger)}.lock.sqlite`);
    assert.ok(Buffer.byteLength(lock) <= 504, lock);
  }
});

void test("a ledger directory that cannot be made fails as os.makedirs does, naming the deepest mkdir", (t) => {
  const root = temp(t);
  const files = nodeStateFiles(root);
  writeFileSync(join(root, "file"), "");
  assert.throws(() => targetLockPath(files, "file/a/b/ledger.jsonl", TARGET), {
    message: `[Errno 20] Not a directory: '${root}/file/a'`,
  });
  assert.throws(() => targetLockPath(files, "file/a/b/ledger.jsonl", TARGET), PyOSError);
  assert.throws(() => targetLockPath(files, "ok/ledger.jsonl", "\ud800"), {
    message: "'utf-8' codec can't encode character '\\ud800' in position 0: surrogates not allowed",
  });
  assert.throws(() => targetLockPath(files, "ok/ledger.jsonl", "a\udfff\ud800b\udc00"), {
    message: "'utf-8' codec can't encode characters in position 1-2: surrogates not allowed",
  });
  // os.makedirs on a path that is a file is FileExistsError, before the target is hashed.
  assert.throws(() => targetLockPath(files, "file/ledger.jsonl", "\ud800"), {
    message: `[Errno 17] File exists: '${root}/file'`,
  });
  assert.throws(() => targetLockPath(files, "file/ledger.jsonl", TARGET), PyFileExistsError);
});

void test("the path helpers keep Python's edge cases: cwd, dangling links, ~ and the umask", (t) => {
  const root = temp(t);
  symlinkSync(root, join(root, "alias"));
  symlinkSync("missing-target", join(root, "dangling"));
  // `os.getcwd()` names the resolved directory, so a linked cwd still yields real paths.
  const files = nodeStateFiles(join(root, "alias"));
  assert.equal(files.abspath("x"), `${root}/x`);
  assert.equal(files.realpath("x"), `${root}/x`);
  // os.makedirs ignores the FileExistsError of a dangling parent and stops at a trailing `.`.
  files.makedirs("dangling/.");
  assert.throws(() => files.makedirs("dangling/x"), {
    message: "[Errno 2] No such file or directory: 'dangling/x'",
  });
  assert.throws(() => files.makedirs("dangling/x"), PyFileNotFoundError);
  assert.throws(() => files.unlink("missing.json"), PyFileNotFoundError);
  assert.throws(() => attemptPath(files, "~nobody/r.json", RANGE, { HOME: root }), Defer);
  assert.throws(() => attemptPath(files, "~/r.json", RANGE, {}), Defer);
  assert.equal(attemptPath(files, "~", RANGE, { HOME: "/" }), `/.queue-${ATTEMPT}`);
  // `_atomic_text` sets the mode after writing, whatever the umask took from the temp file.
  const mask = process.umask(0o277);
  try {
    writeAttemptMarker(files, "u.json", dict({}));
  } finally {
    process.umask(mask);
  }
  assert.equal(lstatSync(join(root, "u.json")).mode & 0o777, 0o600);
});

void test("a symlink loop defers: Python versions resolve it differently", (t) => {
  const root = temp(t);
  symlinkSync("loop", join(root, "loop"));
  assert.throws(() => targetLockPath(nodeStateFiles(root), "loop/ledger.jsonl", TARGET), Defer);
});

void test("markers are written sorted, private and atomic, and read back only as a dict", (t) => {
  const root = temp(t);
  const files = nodeStateFiles(root);
  const path = join(root, "m.json");
  const payload = dict({ z: 1, "\uffff": 2, "\u{1d4b3}": 3, a: [null], decision: "queued" });
  writeAttemptMarker(files, path, payload);
  assert.equal(
    readFileSync(path, "utf8"),
    '{"a": [null], "decision": "queued", "z": 1, "\\uffff": 2, "\\ud835\\udcb3": 3}\n',
  );
  assert.equal(lstatSync(path).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(root), ["m.json"]);
  assert.deepEqual(readAttemptMarker(files, path), payload);
  for (const raw of ["[1]", "null", "{", "\ufeff{}", ""]) {
    writeFileSync(path, raw);
    assert.equal(readAttemptMarker(files, path), null, raw);
  }
  writeFileSync(path, Buffer.from([0x7b, 0xff, 0x7d]));
  assert.equal(readAttemptMarker(files, path), null);
  assert.equal(readAttemptMarker(files, join(root, "missing.json")), null);
  assert.equal(readAttemptMarker(files, root), null);
  // A write that cannot replace its target leaves no temp file behind.
  mkdirSync(join(root, "dir.json"));
  assert.throws(() => writeAttemptMarker(files, "dir.json", payload), PyOSError);
  assert.deepEqual(readdirSync(root).sort(), ["dir.json", "m.json"]);
});

void test("clearing a marker ignores a missing one and raises any other OS error", (t) => {
  const root = temp(t);
  const files = nodeStateFiles(root);
  writeFileSync(join(root, "m.json"), "{}");
  clearAttemptMarker(files, "m.json");
  clearAttemptMarker(files, "m.json");
  assert.deepEqual(readdirSync(root), []);
  mkdirSync(join(root, "dir.json"));
  assert.throws(() => clearAttemptMarker(files, "dir.json"), {
    message: "[Errno 21] Is a directory: 'dir.json'",
  });
  assert.throws(() => clearAttemptMarker(files, "dir.json"), PyOSError);
});

void test("the GitHub marker sits beside --ledger, or the ledger beside the assets file", (t) => {
  const root = temp(t);
  const files = nodeStateFiles(root);
  const name = `land-attempt.${MARKER}.json`;
  const context = (env: Record<string, string>) => ({ env, cwd: root });
  const a = { adapter: "github" };
  assert.equal(
    githubMarkerPath(files, { ...a, ledger: "l/x.jsonl" }, RANGE, context({})),
    `${root}/l/${name}`,
  );
  assert.equal(
    githubMarkerPath(files, { ...a, assets: "c/a.yaml" }, RANGE, context({})),
    `${root}/c/${name}`,
  );
  const assets = { AGENT_ORCHESTRATION_ASSETS: "e/a.yaml", HOME: "/nowhere" };
  assert.equal(githubMarkerPath(files, a, RANGE, context(assets)), `${root}/e/${name}`);
  const home = { AGENT_ORCHESTRATION_ASSETS: "", HOME: `${root}/h//` };
  assert.equal(
    githubMarkerPath(files, a, RANGE, context(home)),
    `${root}/h/.config/agent-orchestration/${name}`,
  );
  assert.throws(() => githubMarkerPath(files, a, RANGE, context({})), Defer);
  assert.throws(() => githubMarkerPath(files, a, dict({ target: TARGET }), context(home)), {
    message: "'base_ref'",
  });
});

void test("a queued receipt is the decision with queued, enqueued_at and merge_commit, sorted and private", (t) => {
  const root = temp(t);
  const files = nodeStateFiles(root);
  const lines: string[] = [];
  const out = (line: string) => lines.push(line);
  const decision = dict({ version: 1, decision: "land", head: SHA });
  const env = { HOME: root };
  assert.equal(
    saveQueuedReceipt(files, out, "~/r.json", decision, "2026-12-22T00:00:00Z", null, env),
    true,
  );
  const queued = `{"decision": "queued", "enqueued_at": "2026-12-22T00:00:00Z", "head": "${SHA}", "version": 1}\n`;
  assert.equal(readFileSync(join(root, "r.json"), "utf8"), queued);
  assert.equal(lstatSync(join(root, "r.json")).mode & 0o777, 0o600);
  for (const falsy of [null, "", 0, false, [], new Map()] as PyJson[]) {
    assert.equal(saveQueuedReceipt(files, out, "r.json", decision, falsy, falsy, env), true);
    assert.equal(
      readFileSync(join(root, "r.json"), "utf8"),
      `{"decision": "queued", "head": "${SHA}", "version": 1}\n`,
    );
  }
  assert.equal(saveQueuedReceipt(files, out, "r.json", decision, null, SHA, env), true);
  assert.ok(readFileSync(join(root, "r.json"), "utf8").includes(`"merge_commit": "${SHA}"`));
  assert.deepEqual(lines, []);
  // An unwritable receipt is false; only a queue (no merge commit) prints the advisory.
  assert.equal(saveQueuedReceipt(files, out, "missing/r.json", decision, null, SHA, env), false);
  assert.deepEqual(lines, []);
  assert.equal(saveQueuedReceipt(files, out, "missing/r.json", decision, "t", null, env), false);
  assert.deepEqual(lines, [
    "advisory: queued but receipt update failed; run the status command above before retrying",
  ]);
  // Only an OSError is a failed save; anything else (here a deferral) propagates.
  const deferring = {
    ...files,
    atomicText: () => {
      throw new Defer("unknown errno");
    },
  };
  assert.throws(
    () => saveQueuedReceipt(deferring, out, "r.json", decision, null, null, env),
    Defer,
  );
});

void test("the cwd resolves links as the kernel does, a replace names both paths, a non-UTF-8 link defers", (t) => {
  const root = temp(t);
  mkdirSync(join(root, "a/b"), { recursive: true });
  symlinkSync("a/b", join(root, "link"));
  mkdirSync(join(root, "dir.json"));
  // After chdir("link/.."), os.getcwd() is <root>/a: the kernel follows the link before the `..`.
  assert.equal(nodeStateFiles(`${root}/link/..`).abspath("x"), `${root}/a/x`);
  const files = nodeStateFiles(root);
  // os.replace names the temp file and the target, as Python prints them.
  const replace = (path: string, message: string) =>
    assert.throws(
      () => writeAttemptMarker(files, path, dict({})),
      (error: Error) => error instanceof PyOSError && untemp(error.message) === message,
    );
  replace("dir.json", `[Errno 21] Is a directory: '${root}/.orch-*' -> 'dir.json'`);
  replace("", `[Errno 2] No such file or directory: '${dirname(root)}/.orch-*' -> ''`);
  replace("missing/m.json", `[Errno 2] No such file or directory: '${root}/missing/.orch-*'`);
  // Python reads a non-UTF-8 link target with surrogateescape; the port cannot spell that path.
  symlinkSync(Buffer.from([0x61, 0xff]), join(root, "bad"));
  assert.throws(() => files.realpath("bad/x"), Defer);
  assert.throws(() => targetLockPath(files, "bad/ledger.jsonl", TARGET), Defer);
});

void test("split, join and normpath are posixpath's on the edge cases", () => {
  // Expected values from Python's posixpath.
  const split: [string, [string, string]][] = [
    ["", ["", ""]],
    ["..", ["", ".."]],
    ["../../a", ["../..", "a"]],
    ["/..", ["/", ".."]],
    ["//a//b/", ["//a//b", ""]],
    ["///a", ["///", "a"]],
    ["a//b", ["a", "b"]],
    ["//", ["//", ""]],
  ];
  for (const [path, parts] of split) assert.deepEqual(pySplit(path), parts, path);
  const normpath: [string, string][] = [
    ["", "."],
    ["..", ".."],
    ["../../a", "../../a"],
    ["a/../../b", "../b"],
    ["/..", "/"],
    ["//a//b/", "//a/b"],
    ["///a", "/a"],
    ["//", "//"],
    ["./..", ".."],
    ["a/./b/..", "a"],
  ];
  for (const [path, normal] of normpath) assert.equal(pyNormpath(path), normal, path);
  const joins: [string, string, string][] = [
    ["", "b", "b"],
    ["a", "/b", "/b"],
    ["a/", "b", "a/b"],
    ["a", "b", "a/b"],
    ["", "", ""],
    ["a//", "", "a//"],
  ];
  for (const [a, b, joined] of joins) assert.equal(pyJoin(a, b), joined, `${a} + ${b}`);
});

void test("the reported queue status is the adapter's only for the same range and a complete answer", () => {
  const cases: [PyJson, string | null][] = [
    [dict({ status: "pending" }), "pending"],
    [dict({ status: "not admitted", head: SHA, base_ref: "main" }), "not admitted"],
    [dict({ status: "pending", head: "b".repeat(40) }), null],
    [dict({ status: "pending", base_ref: "dev" }), null],
    [dict({ status: "pending", base_ref: null }), null],
    [dict({ status: "not admitted", head: null }), null],
    [dict({ status: "removed", reason: "conflict" }), "removed"],
    [dict({ status: "removed", reason: "\ufeff" }), "removed"],
    [dict({ status: "removed", reason: "\u200b" }), "removed"],
    [dict({ status: "removed", reason: " \t\u0085\u3000" }), null],
    [dict({ status: "removed", reason: 3 }), null],
    [dict({ status: "removed", reason: null }), null],
    [dict({ status: "removed", reason: ["x"] }), null],
    [dict({ status: "removed" }), null],
    [dict({ status: "merged", sha: SHA }), "merged"],
    [dict({ status: "merged", sha: "c".repeat(64) }), "merged"],
    [dict({ status: "merged", sha: SHA.toUpperCase() }), null],
    [dict({ status: "merged", sha: "abc" }), null],
    [dict({ status: "merged", sha: [SHA] }), null],
    [dict({ status: "merged", sha: `${SHA}\n` }), null],
    [dict({ status: "merged" }), null],
    [dict({ status: "queued" }), null],
    [dict({ status: "queued", sha: SHA }), null],
    [dict({ sha: SHA }), null],
    [dict({ status: true }), null],
    [[1], null],
    [null, null],
  ];
  for (const [result, status] of cases)
    assert.equal(
      reportedQueueStatus(RANGE, result),
      status,
      JSON.stringify([...(result instanceof Map ? result : [])]),
    );
  assert.throws(() => reportedQueueStatus(dict({ base_ref: "main" }), dict({})), {
    message: "'head'",
  });
});

void test("a GitHub marker is valid only when pending or admitted for this receipt's queue range", () => {
  const marker = dict({
    state: "pending",
    target: TARGET,
    base_ref: "main",
    head: SHA,
    operation: "queue",
  });
  assert.equal(validGithubMarker(marker, RANGE), true);
  assert.equal(validGithubMarker(new Map([...marker, ["state", "admitted"]]), RANGE), true);
  for (const [key, value] of [
    ["state", "queued"],
    ["state", true],
    ["target", "o/r#1"],
    ["base_ref", "dev"],
    ["head", "b".repeat(40)],
    ["operation", "merge"],
  ] as const)
    assert.equal(validGithubMarker(new Map([...marker, [key, value]]), RANGE), false, key);
  assert.equal(validGithubMarker(null, RANGE), false);
  assert.equal(validGithubMarker([1], RANGE), false);
  assert.equal(validGithubMarker(dict({ state: "queued" }), dict({})), false);
  assert.throws(() => validGithubMarker(marker, dict({ target: TARGET })), {
    message: "'base_ref'",
  });
});

/** Locks and a clock that replay `script` for each `tryLock` and `readings` for each reading. */
function scripted(script: boolean[], readings: number[]) {
  const calls: string[] = [];
  const sleeps: number[] = [];
  const locks: Locks = {
    lock: (path, work) => {
      calls.push(`lock ${path}`);
      return work();
    },
    tryLock: (path, work) => {
      calls.push(`try ${path}`);
      return script.shift() === true ? { value: work() } : undefined;
    },
  };
  return {
    calls,
    sleeps,
    locks,
    clock: { monotonic: () => readings.shift() ?? 0, sleep: (s: number) => sleeps.push(s) },
  };
}

void test("bounded_file_lock blocks without a deadline, else retries every 50 ms until it expires", () => {
  const open = scripted([], []);
  assert.equal(
    boundedLock(open.locks, open.clock, "p", undefined, () => 7),
    7,
  );
  assert.deepEqual(open.calls, ["lock p"]);
  const later = scripted([false, false, true], [1, 1.04]);
  assert.equal(
    boundedLock(later.locks, later.clock, "p", 1.07, () => "held"),
    "held",
  );
  assert.deepEqual(
    [later.calls, later.sleeps],
    [
      ["try p", "try p", "try p"],
      [0.05, 1.07 - 1.04],
    ],
  );
  const expired = scripted([false, false], [1, 1.1]);
  assert.throws(() => boundedLock(expired.locks, expired.clock, "p", 1.1, () => 0), {
    constructor: PyTimeoutError,
    message: "wait-checks budget expired while waiting for lock",
  });
  assert.ok(new PyTimeoutError("x") instanceof PyOSError);
  assert.deepEqual(expired.sleeps, [0.05]);
  const failing = scripted([true], []);
  assert.throws(
    () => boundedLock(failing.locks, failing.clock, "p", 2, () => assert.fail("work")),
    { message: "work" },
  );
});

void test("sortedDumps is json.dumps(sort_keys=True): code point order, ASCII escapes", () => {
  assert.equal(
    sortedDumps(
      dict({
        z: 1,
        "\uffff": 2,
        "\u{1d4b3}": 3,
        a: [1.5, null, dict({ y: true, b: "é" })],
        decision: "queued",
      }),
    ),
    '{"a": [1.5, null, {"b": "\\u00e9", "y": true}], "decision": "queued", "z": 1, "\\uffff": 2, "\\ud835\\udcb3": 3}',
  );
});
