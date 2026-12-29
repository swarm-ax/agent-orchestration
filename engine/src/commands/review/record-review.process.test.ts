import assert from "node:assert/strict";
import fs, { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
// Differential test for one recorded turn against the real _record_review on a real ledger: the
// returned turn, every recorded call in order, and the ledger's final bytes (key order, ASCII escapes,
// the store's keys and the final newline) must match Python's, or the port defers.
import { after, test } from "node:test";

import { loadGovernanceArchives, persistGovernanceSummaries } from "./entry-e1.ts";
import { recordReview, type Row } from "./entry.ts";
import {
  body,
  caseArb,
  localRecord,
  ledgerLines,
  KEYS,
  ports,
  silentDefer,
  type Case,
  type RecordState,
} from "./record-harness.process.test.ts";
import { A, B, C, compare, sample, type Op } from "./turn-harness.process.test.ts";

const temp = realpathSync(mkdtempSync(join(resolve(tmpdir()), "ao-record-review-")));
after(() => rmSync(temp, { recursive: true, force: true }));

/** Both ledgers of op `index` with the same starting bytes. */
function seed(index: number, rows: readonly Row[]): void {
  const text = rows.map((row) => JSON.stringify(row) + "\n").join("");
  for (const side of ["py", "ts"]) {
    mkdirSync(join(temp, `${side}-${index}`), { recursive: true });
    writeFileSync(join(temp, `${side}-${index}`, "ledger.jsonl"), text);
  }
}

const folder = (index: number) => join(temp, `py-${index}`);
const record: Row = {
  event: "review-round",
  run_id: "r3",
  repo: "x",
  ref: "main",
  base: A,
  head: B,
  dirty: false,
  result: "findings",
};
const STATE: RecordState = {
  rounds: [],
  decision: {},
  final: {},
  snapshots: [],
  policy: null,
  unresolved: false,
  coords: null,
  cycle: "replay refused",
  held: null,
  accept: {},
  rebase: "review findings require redesign",
  selected: true,
  authors: [],
  hygiene: false,
  round_policy: {},
  patch: ["sha1", "ab"],
  diff: null,
  observed: { source: "checkout", supplied: A, target: null },
  compared: { kind: "patch-changed", error: null },
  keys: KEYS,
  checkout: null,
  context: {},
  implementers: [],
  coverage: true,
  bound: {},
  merge: [C, A],
  target: true,
  coordinates: { base: A, head: B },
  names: [],
  ref_names: [],
  outcomes: [],
  evidence: null,
  manifest: {},
  ci: { lines: [], failed: [], fixes: [], fields: {} },
  identity: null,
  redesign: [],
  aliases: {},
};
const OPTIONS = { max_rounds: 3, on_cap: "final-review", post_cap_fix_review: "never" };

/** Boundary turns, each on its own ledger. */
function edges(): ((index: number) => Case)[] {
  const turn =
    (fields: Partial<Record<string, unknown>>) =>
    (index: number): Case => ({
      op: [
        "record",
        join(folder(index), "ledger.jsonl"),
        fields.record ?? record,
        null,
        null,
        OPTIONS,
        false,
        fields.selfLimit ?? 2,
        { ...STATE, ...(fields.state as Row | undefined) },
      ],
      rows: (fields.rows as Row[] | undefined) ?? [],
    });
  const self = { ...record, event: "self-review", run_id: "s2" };
  const found = { ...record, run_id: "r1", result: "findings", finding_classes: { security: 1 } };
  const stored = { ts: "2025-12-31T09:00:00", host_id: "host-0", skill_version: "1.0.0" };
  return [
    turn({ record: { ...record, _candidate: true }, state: { bound: { candidate_parent: C } } }),
    turn({ record: { ...record, head: "" } }),
    turn({ record: { ...self, _candidate: false } }),
    turn({ record: { ...self, _candidate: 0, head: "" }, state: { checkout: "" } }),
    turn({ record: { ...record, dirty: 1 } }),
    turn({ rows: [{ ...found, repo: "y" }], state: { aliases: { y: "x" } } }),
    // An implementer escalation restarts the finding total.
    turn({
      record: { ...record, implementer: "i1", finding_classes: { security: 1 } },
      rows: [
        { ...found, implementer: "i1" },
        { event: "escalate", role: "implementer", repo: "x", ref: "main", run_id: "e1" },
      ],
    }),
    turn({ record: { ...record, note: "é€😀 \u2028 \u007f" } }),
    turn({ rows: [found] }),
    turn({
      rows: [{ ...record, ...stored, resolves: ["r1"] }],
      record: { ...record, resolves: ["r1", "r2"] },
    }),
    turn({ rows: [{ ...stored, ...record }] }),
    turn({ rows: [{ ...stored, ...record }], state: { checkout: "e".repeat(40) } }),
    turn({
      rows: [{ ...record, ref_identity: { kind: "kept" } }],
      state: { checkout: "e".repeat(40) },
    }),
    turn({ record: self }),
    turn({ rows: [{ event: "usage" }], state: { concurrent: found } }),
    turn({ record: self, state: { concurrent: self } }),
    turn({ record: self, rows: [{ ...self, run_id: "s1" }], selfLimit: 1 }),
    turn({ record: self, rows: [self] }),
    turn({ state: { evidence: "record the evidence first" } }),
    turn({ state: { ci: { lines: ["ci: red"], refuse: "use the original CI result" } } }),
    turn({
      record: { ...record, dirty: true },
      state: { manifest: { candidate_manifest_sha256: "f".repeat(64) } },
    }),
    turn({ state: { identity: { version: 1, kind: "local", namespace: "x", local_id: "main" } } }),
    turn({
      rows: [
        { event: "select", role: "implementer", repo: "x", ref: "main", effective: "p:m-2@high" },
      ],
    }),
    turn({ record: { ...record, implementer: "i1" }, rows: [{ ...found, implementer: "i1" }] }),
  ];
}

void test("a recorded turn and its ledger bytes match _record_review", () => {
  const makers = [...edges(), ...sample(caseArb(folder), 900, 1625)];
  const cases = makers.map((make, index) => make(index));
  for (const [index, { rows, op }] of cases.entries()) {
    seed(index, rows);
    // Python sees the competing writer at lock acquisition. TS injects it after its scan.
    const { concurrent } = op.at(-1) as RecordState;
    if (concurrent)
      writeFileSync(join(folder(index), "ledger.jsonl"), JSON.stringify(concurrent) + "\n", {
        flag: "a",
      });
  }
  const ops: Op[] = cases.map(({ op }) => op);
  compare(ops, { record: localRecord }, body, [
    "resolves_amended_at",
    '\\"exact_run\\":true',
    "\\\\u00e9\\\\u20ac\\\\ud83d\\\\ude00 \\\\u2028 \\\\u007f",
    `\\"idempotency_key\\":\\"${KEYS[0] ?? ""}\\",\\"skill_version\\":\\"1.2.3\\"`,
    '\\"host_id\\":\\"host-0\\"',
    '"invalid","record the evidence first"',
    '"invalid","use the original CI result"',
    '"invalid","use the original result and evidence for review',
    '"candidate_manifest_sha256"',
    '"red_ci":true',
    '"finding_classes":null',
    '"ref_identity":{"version":1,"kind":"local","namespace":"x","local_id":"main"}',
    '"ref_identity":{"kind":"kept"}',
    '"p:m-2@high"',
    '["recorded",1,{"event":"self-review"',
    "self-review",
  ]);
});

const self = { ...record, event: "self-review" };
function race(
  name: string,
  before: (path: string, attempt: number) => void,
  seedLines?: (path: string) => void,
  lockWaitMs = 0,
) {
  const path = join(temp, name + ".jsonl");
  writeFileSync(path, '{"event":"usage"}\n');
  seedLines?.(path);
  let locks = 0;
  const base = ports(path, STATE, []);
  const result = recordReview(
    {
      path,
      record: self,
      now: "2026-01-01T12:30:45",
      selfLimit: 2,
      aliases: new Map(),
      options: OPTIONS,
      adjudicate: false,
      coordinates: STATE.coordinates,
    },
    {
      ...base,
      locks: {
        lockWaitMs,
        lock: (_lock, work) => {
          before(path, ++locks);
          return work();
        },
      },
    },
  );
  assert.ok(result.kind === "recorded");
  return { locks, written: result.written };
}

void test("usage rows exceeding 64 MiB do not consume the snapshot budget", () => {
  const block = (JSON.stringify({ event: "usage", data: "x".repeat(65536) }) + "\n").repeat(16);
  const result = race(
    "large",
    () => undefined,
    (path) => {
      for (let i = 0; i < 64; i++) fs.appendFileSync(path, block);
    },
  );
  assert.deepEqual(result, { locks: 1, written: true });
});

void test("unrelated appends do not invalidate the turn", () => {
  for (const row of [
    { event: "usage" },
    { ...self, repo: "other", ref: "elsewhere", run_id: "other" },
  ]) {
    const result = race(row.event, (file) => fs.appendFileSync(file, JSON.stringify(row) + "\n"));
    assert.deepEqual(result, { locks: 1, written: true });
  }
});

void test("three relevant races read the tail under the fourth lock, then verify the replay", () => {
  const result = race("busy", (path, attempt) => {
    const row = attempt < 4 ? { ...self, run_id: "other" } : self;
    if (attempt <= 4) fs.appendFileSync(path, JSON.stringify(row) + "\n");
  });
  assert.deepEqual(result, { locks: 5, written: false });
});

void test("an append during the scan retries before taking the first lock", () => {
  const original = fs.readSync;
  const path = join(temp, "during.jsonl");
  let appended = false;
  fs.readSync = (fd: number, ...args: unknown[]) => {
    const n = (original as (...values: unknown[]) => number)(fd, ...args);
    if (!appended && fs.fstatSync(fd).ino === fs.statSync(path).ino) {
      appended = true;
      fs.appendFileSync(path, JSON.stringify(self) + "\n");
    }
    return n;
  };
  syncBuiltinESMExports();
  try {
    assert.deepEqual(
      race("during", () => undefined),
      { locks: 1, written: false },
    );
    assert.ok(appended);
  } finally {
    fs.readSync = original;
    syncBuiltinESMExports();
  }
});

void test("the snapshot drops only usage rows, as Python's does", () => {
  const path = join(temp, "events.jsonl");
  const events = ["usage", "gate", "quota-sample", "runtime-evidence"];
  writeFileSync(path, events.map((event) => JSON.stringify({ event }) + "\n").join(""));
  const seen: unknown[] = [];
  const base = ports(path, STATE, []);
  recordReview(
    {
      path,
      record: self,
      now: "2026-01-01T12:30:45",
      selfLimit: 2,
      aliases: new Map(),
      options: OPTIONS,
      adjudicate: false,
      coordinates: STATE.coordinates,
    },
    {
      ...base,
      refRows: (names) => {
        for (const { text } of ledgerLines(path)) seen.push((JSON.parse(text) as Row).event);
        return base.refRows(names);
      },
    },
  );
  assert.deepEqual(seen, events.slice(1));
});

void test("invalid active UTF-8 drops held output, including at decoder flush", () => {
  for (const bytes of [[0xff, 0xfe, 0x0a], [0xe2]]) {
    silentDefer("the ledger is not UTF-8", () =>
      race(
        "encoding",
        () => assert.fail("locked"),
        (path) => writeFileSync(path, Buffer.from(bytes)),
      ),
    );
  }
});

for (const at of [1, 4]) {
  void test(`a rollup at lock ${at} drops held output`, () => {
    silentDefer("rotated ledger segments", () =>
      race("rollup-" + at, (path, attempt) => {
        if (attempt === at) writeFileSync(path + ".rollup", "");
        else fs.appendFileSync(path, JSON.stringify({ ...self, run_id: "other" }) + "\n");
      }),
    );
  });
}

void test("an archive disappearing between listing and lstat retries before locking", (t) => {
  const archive = join(temp, "rotation.jsonl.archive-0000000000000001");
  writeFileSync(archive, "{}\n");
  const original = fs.lstatSync;
  const spy = t.mock.method(fs, "lstatSync", (path: fs.PathLike, options: fs.StatOptions) => {
    if (path === archive && fs.existsSync(archive)) fs.unlinkSync(archive);
    return original(path, options);
  });
  syncBuiltinESMExports();
  try {
    assert.deepEqual(
      race("rotation", () => undefined),
      { locks: 1, written: true },
    );
    assert.equal(fs.existsSync(archive), false);
  } finally {
    spy.mock.restore();
    syncBuiltinESMExports();
  }
});

void test("a warm review snapshot reads the archive cache without streaming the archive", (t) => {
  const path = join(temp, "warm.jsonl");
  const archive = path + ".archive-0000000000000001";
  const usage = JSON.stringify({ event: "usage", data: "x".repeat(500_000) }) + "\n";
  writeFileSync(archive, usage.repeat(4));
  const previous = process.env.XDG_CACHE_HOME;
  process.env.XDG_CACHE_HOME = temp;
  t.after(() => {
    if (previous === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = previous;
  });
  const now = Date.now() + 10_000;
  t.mock.method(Date, "now", () => now);
  const batch = loadGovernanceArchives([archive]);
  assert.equal(persistGovernanceSummaries(batch.pending), 1);
  const inode = fs.statSync(archive).ino;
  const original = fs.readSync;
  let bytes = 0;
  const spy = t.mock.method(fs, "readSync", (fd: number, ...args: unknown[]) => {
    const n = (original as (...values: unknown[]) => number)(fd, ...args);
    if (fs.fstatSync(fd).ino === inode) bytes += n;
    return n;
  });
  syncBuiltinESMExports();
  try {
    assert.deepEqual(
      race("warm", () => undefined),
      { locks: 1, written: true },
    );
    assert.ok(bytes < 100_000, `read ${bytes} archive bytes`);
  } finally {
    spy.mock.restore();
    syncBuiltinESMExports();
  }
});

void test("three conflicts after five seconds of lock wait skip the serialized reload", () => {
  let locks = 0;
  assert.throws(
    () =>
      race(
        "contended",
        (path, attempt) => {
          locks = attempt;
          fs.appendFileSync(path, JSON.stringify({ ...self, run_id: "other" }) + "\n");
        },
        undefined,
        5000,
      ),
    { message: "the ledger changed meanwhile" },
  );
  assert.equal(locks, 3);
});

void test("review evidence, first-round manifest and CI finish before the short append lock", () => {
  const path = join(temp, "short-lock.jsonl");
  writeFileSync(path, "");
  let locked = false;
  const base = ports(path, STATE, []);
  const slow = () => {
    assert.ok(!locked, "slow work held the reviews lock");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
  };
  let heldMs = Infinity;
  const result = recordReview(
    {
      path,
      record: { ...record, dirty: true },
      now: "2026-01-01T12:30:45",
      selfLimit: 2,
      aliases: new Map(),
      options: OPTIONS,
      adjudicate: false,
      coordinates: STATE.coordinates,
    },
    {
      ...base,
      locks: {
        lock: (_lock, work) => {
          locked = true;
          const started = performance.now();
          const answer = work();
          heldMs = performance.now() - started;
          locked = false;
          return answer;
        },
      },
      tail: {
        adjudications: () => (slow(), []),
        evidence: () => (slow(), undefined),
        manifest: () => (slow(), {}),
        ci: () => (slow(), { failed: [], fixes: [] }),
      },
    },
  );
  assert.ok(result.kind === "recorded" && result.written);
  assert.ok(heldMs < 20, String(heldMs));
});

void test("lax review archive reads preserve escaped NUL and skip malformed rows", () => {
  assert.deepEqual(
    race(
      "archive-nul",
      () => undefined,
      (path) => {
        writeFileSync(
          path + ".archive-0000000000000001",
          "bad\n" +
            JSON.stringify({
              ...self,
              run_id: "earlier",
              note: "a\0b",
            }) +
            "\n",
        );
      },
    ),
    { locks: 1, written: true },
  );
});

void test("a duplicate key in an archived review still defers", () => {
  silentDefer("a review row repeats a key", () =>
    race(
      "archive-duplicate",
      () => undefined,
      (path) => {
        const row = JSON.stringify({ ...self, run_id: "earlier" });
        writeFileSync(
          path + ".archive-0000000000000001",
          '{"run_id":"duplicate",' + row.slice(1) + "\n",
        );
      },
    ),
  );
});
