// F16 by example: Python's repr of decoded JSON, the texts whose repr or case Python's Unicode
// tables decide, the advisory cache inside its lock, the live range's checks, and the GitHub rollup
// read once per replay. ci-report.process.test.ts checks the same functions against Python.
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { recordedOutputs, rehearse, resetWrite, runInBatch } from "../../../slice-router/wrote.ts";
import { Defer } from "../../review/report-text.ts";
import type { ForgeRange } from "../ports.ts";
import {
  newCiAdvisories,
  nodeLocks,
  nodeStateFiles,
  PyFloat,
  PyOSError,
  reportForgeCi,
  reportGithubLandingCi,
  reportRangeCi,
  reprJson,
  reviewForgeCi,
  saveCiAdvisories,
  useFileLock,
} from "./entry.ts";
import type { Check, CiPorts, PyJson, RollupCache, UnsavedCi } from "./entry.ts";

const SHA = "a".repeat(40);

void test("repr of a decoded JSON value is Python's", () => {
  const cases: [PyJson | undefined, string][] = [
    [undefined, "None"],
    [null, "None"],
    [true, "True"],
    [false, "False"],
    [-3, "-3"],
    [new PyFloat(1), "1.0"],
    [new PyFloat(Number.POSITIVE_INFINITY), "inf"],
    [new PyFloat(Number.NaN), "nan"],
    ["it's", `"it's"`],
    [`a'b"c`, `'a\\'b"c'`],
    ["a\nb\u007f", "'a\\nb\\x7f'"],
    ["a\u2014b\u2028", "'a\u2014b\\u2028'"],
    [[1, "x", null, []], "[1, 'x', None, []]"],
    [new Map<string, PyJson>(), "{}"],
    [
      new Map<string, PyJson>([
        ["k", new Map([["n", new PyFloat(2.5)]])],
        ["z", false],
      ]),
      "{'k': {'n': 2.5}, 'z': False}",
    ],
  ];
  for (const [value, shown] of cases) assert.equal(reprJson(value), shown, shown);
  for (const value of ["caf\u00e9", "\u{1f600}", 2 ** 60, ["\u00e9"]])
    assert.throws(() => reprJson(value), Defer, String(value));
});

const state = (checks: PyJson, draft: PyJson = true) =>
  new Map<string, PyJson>([
    ["head", SHA],
    ["target", "github.com/o/r#12"],
    ["draft", draft],
    ["checks", checks],
  ]);
const check = (name: PyJson, status: PyJson, required?: PyJson) =>
  new Map<string, PyJson>([
    ["name", name],
    ["status", status],
    ...(required === undefined ? [] : [["required", required] as [string, PyJson]]),
  ]);

void test("a name or status Python's Unicode tables decide defers; known punctuation reports", () => {
  const lines: string[] = [];
  const report = reportForgeCi(
    state([check("a\u2014b", "FAILURE"), check("x\ty", "\u00e9")]),
    {},
    (line) => lines.push(line),
  );
  assert.deepEqual(report.failures, ["a\u2014b (required status unknown)"]);
  assert.deepEqual(lines, [`CI at ${SHA}: passed: none; failed: a\u2014b; skipped: none`]);
  for (const odd of [check("caf\u00e9", "success"), check("lint", "\u017fuccess")])
    assert.throws(() => reportForgeCi(state([odd]), {}, () => undefined), Defer);
});

/** Cache ports on `files`, with each lock edge and file call in `events`. */
function cachePorts(events: string[], fail: boolean, out: string[]): CiPorts {
  const files = nodeStateFiles("/");
  return {
    files: {
      ...files,
      realpath: (path) => path,
      readJson: () => {
        events.push("read");
        throw new PyOSError("missing");
      },
      atomicText: () => {
        events.push("write");
        if (fail) throw new PyOSError("read-only");
      },
    },
    locks: {
      lock: (path, work) => {
        events.push(`lock ${path}`);
        try {
          return work();
        } finally {
          events.push("unlock");
        }
      },
      tryLock: () => assert.fail("blocking lock only"),
    },
    env: {},
    full: false,
    out: (line) => out.push(line),
  };
}

void test("the advisory cache is read and written inside its lock, a failed write too", () => {
  const range: ForgeRange = {
    repo: "github.com/o/r",
    target: "github.com/o/r#12",
    base: "c".repeat(40),
    base_ref: "main",
    head: SHA,
    draft: true,
    checks: [{ name: "lint", status: "success", required: 1.5 }],
  };
  for (const fail of [false, true]) {
    const [events, out]: [string[], string[]] = [[], []];
    reportRangeCi(cachePorts(events, fail, out), "/l/ledger.jsonl", range);
    assert.deepEqual(events, [
      "lock /l/ledger.jsonl.ci-advisories.json.lock",
      "read",
      "write",
      "unlock",
    ]);
    // A draft-only report prints no summary without skipped checks; a failed write returns them all.
    assert.deepEqual(out, [
      `advisory: CI at ${SHA}: CI check 'lint' has invalid required value 1.5; set required to a JSON boolean for CI check 'lint' in the forge response (got 1.5)`,
    ]);
  }
  // An index key, which a JavaScript object lists first, defers.
  const reordered = { ...range, checks: [{ "0": 1, name: "lint", status: "success" }] };
  assert.throws(
    () => reportRangeCi(cachePorts([], false, []), "/l/ledger.jsonl", reordered),
    Defer,
  );
});

void test("#1646 F1: an advisory cache that defers drops the draft's lines printed before it", () => {
  const range: ForgeRange = {
    repo: "github.com/o/r",
    target: "github.com/o/r#12",
    base: "c".repeat(40),
    base_ref: "main",
    head: SHA,
    draft: true,
    checks: [{ name: "lint", status: "skipped", required: 1.5 }],
  };
  const printed: string[] = [];
  reportRangeCi(cachePorts([], false, printed), "/l/ledger.jsonl", range);
  assert.equal(printed.length, 2);
  assert.ok(printed[0]?.startsWith(`CI at ${SHA}: `) === true);
  // Past 4,300 digits the cache limit defers, after the summary line.
  const env = { AGENT_ORCHESTRATION_CI_ADVISORY_CACHE_LIMIT: `${"0".repeat(4300)}1` };
  const lines: string[] = [];
  const ports = { ...cachePorts([], false, lines), env };
  assert.throws(() => reportRangeCi(ports, "/l/ledger.jsonl", range), Defer);
  assert.deepEqual(lines, []);
});

void test("a GitHub rollup is read once per replay and reused only for its item and head", () => {
  const calls: unknown[] = [];
  const rollup: Check[] = [{ name: "lint", status: "failed", required: true }];
  const evidence = (item: { repo: string; itemId: string }, head: string) => {
    calls.push([item.itemId, head]);
    return [rollup, null] as const;
  };
  const cache: RollupCache = {};
  const item = { repo: "github.com/o/r", itemId: "12" };
  const lines: string[] = [];
  const emit = (line: string) => lines.push(line);
  assert.deepEqual(reportGithubLandingCi(evidence, cache, item, SHA, undefined, emit), rollup);
  assert.deepEqual(lines, [
    `CI at ${SHA}: passed: none; failed: lint; skipped: none; pending: none`,
    `advisory: CI failed for lint at ${SHA}`,
  ]);
  assert.deepEqual(reportGithubLandingCi(evidence, cache, { ...item }, SHA, 5, emit), rollup);
  assert.equal(reportGithubLandingCi(evidence, cache, item, "b".repeat(40), 5, emit), undefined);
  assert.deepEqual(calls, [["12", SHA]]);
  assert.equal(lines.length, 2);
});

void test("a forge state under another user's home defers", () => {
  const files = nodeStateFiles("/");
  assert.throws(
    () => reviewForgeCi(files, { HOME: "/h" }, "~nobody/state.json", "o/r#1", SHA, () => undefined),
    Defer,
  );
});

void test("a cache limit below 1 or int() cannot read keeps the newest 500 fingerprints", () => {
  const written: string[] = [];
  const cached = Array.from({ length: 501 }, (_, index) => `d${index}`);
  // int() strips no \x1c, which str.strip would.
  for (const limit of ["0", "-1", undefined, "\x1c1"]) {
    const ports = cachePorts([], false, []);
    const counted: CiPorts = {
      ...ports,
      files: {
        ...ports.files,
        readJson: () => cached,
        atomicText: (_path, text) => written.push(text),
      },
      env: limit === undefined ? {} : { AGENT_ORCHESTRATION_CI_ADVISORY_CACHE_LIMIT: limit },
    };
    const fresh = newCiAdvisories(counted, "/l/ledger.jsonl", state([]), new Map([["m", "fix"]]));
    assert.deepEqual(fresh, ["m"]);
    const kept = JSON.parse(written.pop() ?? "[]") as string[];
    assert.equal(kept.length, 500, String(limit));
    assert.deepEqual(kept.slice(0, 2), ["d2", "d3"]);
  }
  // Past 4,300 digits, PYTHONINTMAXSTRDIGITS decides.
  const env = { AGENT_ORCHESTRATION_CI_ADVISORY_CACHE_LIMIT: `${"0".repeat(4300)}1` };
  const long = { ...cachePorts([], false, []), env };
  assert.throws(
    () => newCiAdvisories(long, "/l/ledger.jsonl", state([]), new Map([["m", "x"]])),
    Defer,
  );
});

void test("a command saves its advisories at its end, and its second report knows the first", (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ci-report-")));
  const ledger = join(root, "ledger.jsonl");
  const cache = ledger + ".ci-advisories.json";
  const events: string[] = [];
  useFileLock((path, create) => {
    events.push(`${create ? "take" : "peek"} ${path.slice(ledger.length)}`);
    return () => events.push("release");
  });
  t.after(() => {
    useFileLock(undefined);
    rmSync(root, { recursive: true });
  });
  const shown: string[] = [];
  const unsaved: UnsavedCi = { texts: new Map(), saves: [] };
  const files = nodeStateFiles(root);
  const out = (line: string) => void shown.push(line.split("'")[1] ?? line);
  const locks = nodeLocks({ sleep: () => assert.fail("no wait expected") });
  const ports: CiPorts = { files, locks, env: {}, full: false, out, unsaved };
  const report = (...names: string[]) =>
    reportRangeCi(ports, ledger, {
      repo: "github.com/o/r",
      target: "github.com/o/r#12",
      base: "c".repeat(40),
      base_ref: "main",
      head: SHA,
      draft: true,
      checks: names.map((name) => ({ name, status: "odd" })),
    });
  report("lint");
  report("lint", "build");
  assert.deepEqual(shown, ["lint", "build"]);
  const peeks = ["peek .ci-advisories.json.lock", "release"];
  assert.deepEqual([events, readdirSync(root)], [[...peeks, ...peeks], []]);
  // Nor is anything saved ahead of admission, or in a batch that a later step can leave to Python.
  rehearse(() => saveCiAdvisories(unsaved));
  runInBatch(() => saveCiAdvisories(unsaved));
  assert.deepEqual(readdirSync(root), []);
  events.length = 0;
  resetWrite();
  saveCiAdvisories(unsaved);
  assert.deepEqual(recordedOutputs(), [{ path: cache, transient: false }]);
  assert.deepEqual(events.slice(0, 2), ["take .ci-advisories.json.lock", "release"]);
  assert.equal((JSON.parse(readFileSync(cache, "utf8")) as string[]).length, 2);
  // In a folder that takes no file, no report knows what an earlier one printed.
  rmSync(cache);
  chmodSync(root, 0o500);
  shown.length = 0;
  report("unit");
  report("unit");
  chmodSync(root, 0o700);
  assert.deepEqual(shown, ["unit", "unit"]);
  // The command has answered: a cache that cannot be saved only prints an advisory again.
  useFileLock(() => {
    throw new Error("no lock");
  });
  saveCiAdvisories(unsaved);
});
