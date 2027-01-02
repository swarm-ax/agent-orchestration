// Differential and lock-order tests for Round 1 findings F1–F5 on `ledger-dedup.ts` /
// `review-append.ts` / `store.ts` / `ordered-store.ts` / `reader.ts`.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";

import { pyJsonLoadsLenient } from "../landing/forge/py-json.ts";
import { appendStream } from "../ledger/ordered-store.ts";
import { appendLine, LEDGER_LOCK } from "../ledger/store.ts";
import { dedupScansBoth, hasDuplicate } from "./ledger-dedup.ts";
import { reviewWriter } from "./review-append.ts";

type Row = Record<string, unknown>;
const SCRIPTS = resolve(import.meta.dirname, "../../../../skills/agent-orchestration/scripts");
const NO_ASSETS = { map: new Map(), text: "" };
const HOST_ID = "test-host-id-dedup-r1";

const VERSION = (() => {
  const res = spawnSync(
    "python3",
    [
      "-c",
      "import sys; sys.path.insert(0, sys.argv[1]); import orch_ledger as l; print(l.installed_skill_version())",
      SCRIPTS,
    ],
    { encoding: "utf8" },
  );
  return res.stdout.trim();
})();

const PY_APPEND = `
import json, sys
sys.path.insert(0, sys.argv[1])
import orch_core as core
path, row_json, keys_json = sys.argv[2], sys.argv[3], sys.argv[4]
row = json.loads(row_json)
keys = tuple(json.loads(keys_json))
ok = core._append_ledger(path, row, keys)
print(json.dumps({"appended": ok}))
`;

function tempEnv(t: TestContext) {
  const base = process.env["TMPDIR"] ?? "/tmp";
  const dir = mkdtempSync(join(base, "dedup-r1-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const state = join(dir, "state");
  mkdirSync(state, { recursive: true });
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    XDG_STATE_HOME: state,
    AO_HOST_ID: HOST_ID,
    AO_NO_DAEMON: "1",
    AO_ENGINE: "python",
  };
  return { dir, env };
}

function pyAppend(
  path: string,
  rowJson: string,
  keys: readonly string[],
  env: Readonly<Record<string, string>>,
): boolean {
  const res = spawnSync(
    "python3",
    ["-c", PY_APPEND, SCRIPTS, path, rowJson, JSON.stringify(keys)],
    {
      env,
      encoding: "utf8",
    },
  );
  assert.equal(res.status, 0, res.stderr);
  const parsed = JSON.parse(res.stdout) as { appended: boolean };
  return parsed.appended;
}

function nonEmptyLines(path: string): string[] {
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((l) => l.trim() !== "");
}

void test("F1: ordered ledger with .order and .usage.jsonl deduplicates without rotating or mutating .order", (t) => {
  const { dir, env } = tempEnv(t);
  const ledger = join(dir, "ledger.jsonl");
  const order = ledger + ".order";
  const usage = ledger + ".usage.jsonl";
  const entry = { event: "merge-review-chain", repo: "demo", ref: "demo#7", head: "a".repeat(40) };
  const seed = JSON.stringify({ ...entry, ts: "2027-01-01T00:00:00+00:00" }) + "\n";
  writeFileSync(ledger, seed);
  // Start in mixed ("M") mode with an existing .usage.jsonl and force a transition to split ("S")
  // with rotate_bytes=1 so any prepare() before dedup would rotate and append to .order.
  writeFileSync(order, "M");
  writeFileSync(usage, "");
  const splitAssets = {
    map: new Map<string, unknown>([
      [
        "preferences",
        new Map<string, unknown>([
          [
            "ledger",
            new Map<string, unknown>([
              ["layout", "split"],
              ["rotate_bytes", 1],
            ]),
          ],
        ]),
      ],
    ]) as unknown as typeof NO_ASSETS.map,
    text: "preferences:\n  ledger:\n    layout: split\n    rotate_bytes: 1\n",
  };
  const keys = Object.keys(entry);
  const held = reviewWriter(ledger, splitAssets, {
    env,
    skillVersion: VERSION,
    ordered: true,
    dedupKeys: keys,
  })({ ...entry, ts: "2027-01-01T00:05:00+00:00" }, () => undefined);
  assert.equal(held, undefined);
  assert.equal(readFileSync(order, "utf8"), "M", ".order must not change on duplicate");
  assert.equal(readFileSync(ledger, "utf8"), seed, "ledger must not change on duplicate");
  const archives = readdirSync(dir).filter((n) => n.includes(".archive-"));
  assert.deepEqual(archives, [], "must not rotate on duplicate");

  // A distinct row under the same ordered+split setup must succeed without deferring.
  const entry2 = { ...entry, head: "b".repeat(40) };
  const held2 = reviewWriter(ledger, splitAssets, {
    env,
    skillVersion: VERSION,
    ordered: true,
    dedupKeys: keys,
  })({ ...entry2, ts: "2027-01-01T00:06:00+00:00" }, () => undefined);
  assert.equal(held2, undefined);
  assert.equal(readFileSync(order, "utf8").startsWith("MS"), true);
});

void test("F2: repeated JSON keys (last wins) and ints > 2**53 match Python", (t) => {
  const { dir, env } = tempEnv(t);
  const tsFile = join(dir, "ts-f2.jsonl");
  const pyFile = join(dir, "py-f2.jsonl");
  // Seed contains: repeated key `extra` (outside dedupKeys), repeated key `k` (inside dedupKeys,
  // last value 2 wins), and exact >2**53 integer 9007199254740993.
  const seed =
    '{"event":"d","k":1,"k":2,"extra":"a","extra":"b","n":9007199254740993,"ts":"2027-01-01T00:00:00+00:00"}\n';
  writeFileSync(tsFile, seed);
  writeFileSync(pyFile, seed);
  const keys = ["event", "k", "n"];
  const sameJson = '{"event":"d","k":2,"n":9007199254740993,"ts":"2027-01-01T00:01:00+00:00"}';
  const oldKeyJson = '{"event":"d","k":1,"n":9007199254740993,"ts":"2027-01-01T00:02:00+00:00"}';
  const offByOneJson = '{"event":"d","k":2,"n":9007199254740992,"ts":"2027-01-01T00:03:00+00:00"}';

  assert.equal(pyAppend(pyFile, sameJson, keys, env), false);
  assert.equal(pyAppend(pyFile, oldKeyJson, keys, env), true);
  assert.equal(pyAppend(pyFile, offByOneJson, keys, env), true);

  assert.equal(hasDuplicate(tsFile, { event: "d", k: 2, n: 9007199254740993n }, keys), true);
  assert.equal(hasDuplicate(tsFile, { event: "d", k: 1, n: 9007199254740993n }, keys), false);
  assert.equal(hasDuplicate(tsFile, { event: "d", k: 2, n: 9007199254740992n }, keys), false);

  // Also ensure reviewWriter does not defer on the repeated-key / bigint existing row.
  const row: Row = { event: "d", k: 2, n: 9007199254740993n };
  assert.equal(hasDuplicate(tsFile, row, keys), true);
  const safeDup = { event: "d", k: 2, ref: "demo#1", ts: "2027-01-01T00:01:00+00:00" };
  const held = reviewWriter(tsFile, NO_ASSETS, {
    env,
    skillVersion: VERSION,
    dedupKeys: ["event", "k"],
  })(safeDup, () => undefined);
  assert.equal(held, undefined);
  assert.equal(nonEmptyLines(tsFile).length, 1);
  assert.equal(nonEmptyLines(pyFile).length, 3);
});

void test("F3: non-ASCII UTF-8 event name deduplicates like Python (raw UTF-8, no \\u escape)", (t) => {
  const { dir, env } = tempEnv(t);
  const tsFile = join(dir, "ts-cafe.jsonl");
  const pyFile = join(dir, "py-cafe.jsonl");
  const entry = { event: "café", repo: "demo", ref: "demo#7" };
  const keys = Object.keys(entry);
  const r1 = { ...entry, ts: "2027-01-01T00:00:00+00:00" };
  const r2 = { ...entry, ts: "2027-01-01T00:01:00+00:00" };
  // Write raw UTF-8 bytes ("café", not "\u00e9") so any Latin-1 byte prefilter fails to match.
  const rawSeed = JSON.stringify(r1) + "\n";
  assert.equal(rawSeed.includes("\\"), false);
  writeFileSync(tsFile, rawSeed, "utf8");
  writeFileSync(pyFile, rawSeed, "utf8");

  assert.equal(pyAppend(pyFile, JSON.stringify(r2), keys, env), false);

  const w = reviewWriter(tsFile, NO_ASSETS, { env, skillVersion: VERSION, dedupKeys: keys });
  assert.equal(
    w(r2, () => undefined),
    undefined,
  );
  assert.equal(nonEmptyLines(tsFile).length, 1);
  assert.equal(nonEmptyLines(pyFile).length, 1);
});

void test("F4: missing parent directory runs dedup only after acquiring the write lock", (t) => {
  const { dir } = tempEnv(t);

  // appendLine path: parent dir does not exist initially; verify lock is held when skip runs.
  const nested1 = join(dir, "missing-a", "ledger.jsonl");
  let depth1 = 0;
  let sawSkip1 = false;
  appendLine(
    nested1,
    '{"event":"a"}\n',
    false,
    undefined,
    undefined,
    0,
    {
      lock: (path, work) => {
        assert.equal(path, nested1 + LEDGER_LOCK);
        depth1++;
        try {
          return work();
        } finally {
          depth1--;
        }
      },
    },
    () => {
      assert.equal(existsSync(join(dir, "missing-a")), true, "dir must exist before skip runs");
      assert.equal(depth1, 1, "skip must run while lock is held on appendLine");
      sawSkip1 = true;
    },
  );
  assert.equal(sawSkip1, true);

  // appendStream path: verify skip runs inside lock, not before prepareLedgerDir.
  const nested2 = join(dir, "missing-b", "ledger.jsonl");
  let lockDepth = 0;
  let sawLockedSkip = false;
  appendStream(
    nested2,
    {
      split: false,
      telemetry: false,
      rotateAt: 0,
      usageRotateAt: 0,
      durable: false,
      locks: {
        lock: (path, work) => {
          assert.equal(path, nested2 + LEDGER_LOCK);
          lockDepth++;
          try {
            return work();
          } finally {
            lockDepth--;
          }
        },
      },
      skip: () => {
        assert.equal(lockDepth, 1, "skip must run while lock is held on appendStream");
        sawLockedSkip = true;
        return true;
      },
    },
    () => ['{"event":"b"}\n'],
  );
  assert.equal(sawLockedSkip, true);
  assert.equal(existsSync(nested2), false, "skip=true must write nothing");
});

void test("F5: nested and top-level NaN match CPython 3.14 json.loads singleton semantics", (t) => {
  const { dir, env } = tempEnv(t);
  const pyFile = join(dir, "py-nan.jsonl");
  const tsFile = join(dir, "ts-nan.jsonl");
  const seed = '{"event":"e","x":[NaN],"y":NaN}\n';
  writeFileSync(pyFile, seed);
  writeFileSync(tsFile, seed);
  // CPython json.loads interns NaN to one singleton:
  // - nested [NaN] == [NaN] (list compares element identity first) -> True (duplicate, not appended)
  assert.equal(pyAppend(pyFile, '{"event":"e","x":[NaN]}', ["event", "x"], env), false);
  const parsedNested = pyJsonLoadsLenient('{"event":"e","x":[NaN]}') as ReadonlyMap<
    string,
    unknown
  >;
  assert.equal(
    hasDuplicate(tsFile, { event: "e", x: parsedNested.get("x") }, ["event", "x"]),
    true,
  );
  // - nested [NaN] vs fresh float("nan") (distinct object) -> False
  assert.equal(hasDuplicate(tsFile, { event: "e", x: [Number.NaN] }, ["event", "x"]), false);
  // - top-level NaN == NaN -> False (not a duplicate, appended)
  assert.equal(pyAppend(pyFile, '{"event":"e","y":NaN}', ["event", "y"], env), true);
  const parsedTop = pyJsonLoadsLenient('{"event":"e","y":NaN}') as ReadonlyMap<string, unknown>;
  assert.equal(hasDuplicate(tsFile, { event: "e", y: parsedTop.get("y") }, ["event", "y"]), false);
});

void test("F1a: telemetry set matches Python (runtime-evidence scans .usage.jsonl; gate does not)", (t) => {
  const { dir, env } = tempEnv(t);
  const pyLedger = join(dir, "py.jsonl");
  const tsLedger = join(dir, "ts.jsonl");
  const reRow = { event: "runtime-evidence", id: "re-1", ts: "2027-01-01T00:00:00+00:00" };
  const gateRow = { event: "gate", id: "g-1", ts: "2027-01-01T00:00:00+00:00" };
  for (const base of [pyLedger, tsLedger]) {
    writeFileSync(base, "");
    writeFileSync(base + ".order", "S");
    writeFileSync(
      base + ".usage.jsonl",
      JSON.stringify(reRow) + "\n" + JSON.stringify(gateRow) + "\n",
    );
  }
  const pyOpts =
    "import json, sys; sys.path.insert(0, sys.argv[1]); import orch_store, orch_core as core; " +
    "s = orch_store.JsonlStore(core._ledger, sys.argv[2], lambda: core._ledger._Settings('split', 0, 0, 4, False, 90, None)); " +
    "print(json.dumps(s.append_decision(json.loads(sys.argv[3]), dedup_keys=('event','id'))))";
  const pyRun = (row: Row) => {
    const r = spawnSync("python3", ["-c", pyOpts, SCRIPTS, pyLedger, JSON.stringify(row)], {
      env,
      encoding: "utf8",
    });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout) as boolean;
  };
  assert.equal(pyRun({ ...reRow, ts: "2027-01-01T00:01:00+00:00" }), false);
  assert.equal(pyRun({ ...gateRow, ts: "2027-01-01T00:01:00+00:00" }), true);

  assert.equal(hasDuplicate(tsLedger, reRow, ["event", "id"]), true);
  assert.equal(hasDuplicate(tsLedger, gateRow, ["event", "id"]), false);
});

void test("F1b: ordered-store holds both locks when scanning both streams and never drops locks across prepare", (t) => {
  const { dir } = tempEnv(t);
  // Part 1: skipBothLocks holds both real and usage locks in canonical order during skip and write.
  const ledger1 = join(dir, "both.jsonl");
  const usage1 = ledger1 + ".usage.jsonl";
  const held1: string[] = [];
  let sawBoth = false;
  appendStream(
    ledger1,
    {
      split: false,
      telemetry: false,
      rotateAt: 0,
      usageRotateAt: 0,
      durable: false,
      skipBothLocks: true,
      locks: {
        lock: (path, work) => {
          held1.push(path);
          try {
            return work();
          } finally {
            held1.pop();
          }
        },
      },
      skip: () => {
        sawBoth =
          held1.length === 2 &&
          held1[0] === ledger1 + LEDGER_LOCK &&
          held1[1] === usage1 + LEDGER_LOCK;
        return true;
      },
    },
    () => ['{"event":"x"}\n'],
  );
  assert.equal(
    sawBoth,
    true,
    "both real and usage locks must be held in order during dual-stream skip",
  );

  // Part 2: layout transition holds both locks across skip -> prepare -> write without dropping locks.
  const ledger2 = join(dir, "trans.jsonl");
  writeFileSync(ledger2, '{"event":"seed"}\n');
  writeFileSync(ledger2 + ".order", "M");
  writeFileSync(ledger2 + ".usage.jsonl", "");
  const events: string[] = [];
  appendStream(
    ledger2,
    {
      split: true,
      telemetry: false,
      rotateAt: 1,
      usageRotateAt: 0,
      durable: false,
      locks: {
        lock: (path, work) => {
          events.push(`+${path}`);
          try {
            return work();
          } finally {
            events.push(`-${path}`);
          }
        },
      },
      skip: () => {
        events.push("skip");
        return false;
      },
      ready: () => {
        events.push("ready");
      },
    },
    () => ['{"event":"new"}\n'],
  );
  assert.equal(events.indexOf("skip") < events.indexOf("ready"), true);
  const between = events.slice(events.indexOf("skip"), events.indexOf("ready"));
  assert.equal(
    between.some((e) => e.startsWith("-")),
    false,
    `locks must not be released between skip/prepare/write: ${JSON.stringify(events)}`,
  );
});

void test("F2a: line with 4301-digit integer is skipped like Python without deferring", (t) => {
  const { dir, env } = tempEnv(t);
  const tsFile = join(dir, "ts-big.jsonl");
  const pyFile = join(dir, "py-big.jsonl");
  const huge = "9".repeat(4301);
  const seed = `{"event":"other","huge":${huge}}\n{"event":"match","id":"ok"}\n`;
  writeFileSync(tsFile, seed);
  writeFileSync(pyFile, seed);
  const keys = ["event", "id"];
  const row = { event: "other", id: "new", ts: "2027-01-01T00:00:00+00:00" };
  assert.equal(pyAppend(pyFile, JSON.stringify(row), keys, env), true);
  assert.equal(hasDuplicate(tsFile, row, keys), false);
  const dup = { event: "match", id: "ok", ts: "2027-01-01T00:00:00+00:00" };
  assert.equal(pyAppend(pyFile, JSON.stringify(dup), keys, env), false);
  assert.equal(hasDuplicate(tsFile, dup, keys), true);
});

void test("PR3902-F1: bare CR-separated rows in a rotated archive deduplicate like Python", (t) => {
  const { dir, env } = tempEnv(t);
  const pyFile = join(dir, "py-cr.jsonl");
  const tsFile = join(dir, "ts-cr.jsonl");
  const archiveSuffix = ".archive-0000000000000001";
  const raw =
    JSON.stringify({ event: "other", id: "a" }) +
    "\r" +
    JSON.stringify({ event: "match", id: "b" }) +
    "\r";
  writeFileSync(pyFile, "");
  writeFileSync(tsFile, "");
  writeFileSync(pyFile + archiveSuffix, raw);
  writeFileSync(tsFile + archiveSuffix, raw);
  const keys = ["event", "id"];
  const dup = { event: "match", id: "b", ts: "2027-01-01T00:00:00+00:00" };
  const fresh = { event: "match", id: "c", ts: "2027-01-01T00:01:00+00:00" };
  assert.equal(pyAppend(pyFile, JSON.stringify(dup), keys, env), false);
  assert.equal(pyAppend(pyFile, JSON.stringify(fresh), keys, env), true);
  assert.equal(hasDuplicate(tsFile, dup, keys), true);
  assert.equal(hasDuplicate(tsFile, fresh, keys), false);
});

void test("PR3902-F2: non-string event with event in dedupKeys scans only the main stream like Python", (t) => {
  const { dir, env } = tempEnv(t);
  const pyLedger = join(dir, "py-null.jsonl");
  const tsLedger = join(dir, "ts-null.jsonl");
  const nullRow = { event: null, id: "n-1", ts: "2027-01-01T00:00:00+00:00" };
  const intRow = { event: 123, id: "i-1", ts: "2027-01-01T00:00:00+00:00" };
  for (const base of [pyLedger, tsLedger]) {
    writeFileSync(base, "");
    writeFileSync(base + ".order", "S");
    writeFileSync(
      base + ".usage.jsonl",
      JSON.stringify(nullRow) + "\n" + JSON.stringify(intRow) + "\n",
    );
  }
  const pyOpts =
    "import json, sys; sys.path.insert(0, sys.argv[1]); import orch_store, orch_core as core; " +
    "s = orch_store.JsonlStore(core._ledger, sys.argv[2], lambda: core._ledger._Settings('split', 0, 0, 4, False, 90, None)); " +
    "print(json.dumps(s.append_decision(json.loads(sys.argv[3]), dedup_keys=('event','id'))))";
  const pyRun = (row: Row) => {
    const r = spawnSync("python3", ["-c", pyOpts, SCRIPTS, pyLedger, JSON.stringify(row)], {
      env,
      encoding: "utf8",
    });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout) as boolean;
  };
  assert.equal(pyRun({ ...nullRow, ts: "2027-01-01T00:01:00+00:00" }), true);
  assert.equal(pyRun({ ...intRow, ts: "2027-01-01T00:01:00+00:00" }), true);

  assert.equal(dedupScansBoth(nullRow, ["event", "id"]), false);
  assert.equal(dedupScansBoth(intRow, ["event", "id"]), false);
  assert.equal(dedupScansBoth(nullRow, ["id"]), true);
  assert.equal(hasDuplicate(tsLedger, nullRow, ["event", "id"]), false);
  assert.equal(hasDuplicate(tsLedger, intRow, ["event", "id"]), false);
});

void test("PR3902-F3: appendLine rejects concurrent split layout activation before running skip", (t) => {
  const { dir, env } = tempEnv(t);
  const directLedger = join(dir, "direct.jsonl");
  writeFileSync(directLedger, "");
  let skipCalled = false;
  assert.throws(
    () =>
      appendLine(
        directLedger,
        '{"event":"x"}\n',
        false,
        undefined,
        undefined,
        0,
        {
          lock: (_path, work) => {
            writeFileSync(directLedger + ".order", "S");
            writeFileSync(directLedger + ".usage.jsonl", '{"id":"dup-1"}\n');
            return work();
          },
        },
        () => {
          skipCalled = true;
        },
      ),
    (err: unknown) => err instanceof Error && err.message === "split or ordered ledger",
  );
  assert.equal(skipCalled, false, "skip must not run after split layout activated");

  const writerLedger = join(dir, "writer.jsonl");
  writeFileSync(writerLedger, "");
  const row = { event: "merge-review-chain", id: "dup-1", ts: "2027-01-01T00:00:00+00:00" };
  assert.throws(
    () =>
      reviewWriter(writerLedger, NO_ASSETS, {
        env,
        skillVersion: VERSION,
        dedupKeys: ["id"],
        locks: {
          lock: (_path, work) => {
            writeFileSync(writerLedger + ".order", "S");
            writeFileSync(writerLedger + ".usage.jsonl", JSON.stringify(row) + "\n");
            return work();
          },
        },
      })(row, () => undefined),
    (err: unknown) =>
      err instanceof Error &&
      err.constructor.name === "Defer" &&
      err.cause instanceof Error &&
      err.cause.message === "split or ordered ledger",
  );
  assert.equal(readFileSync(writerLedger, "utf8"), "", "must not write after layout activation");
});
