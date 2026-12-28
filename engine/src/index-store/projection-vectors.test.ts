import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { refresh, type Snapshot } from "../../tooling/projection-queries.ts";
import { cleanRef } from "../projection/clean-ref.ts";
import { ScannerRequired, type Source } from "../projection/fold.ts";
import { digest, openProjection } from "../projection/sqlite.ts";

const FIXTURE = join(import.meta.dirname, "../../../tests/fixtures/projection");
const RAW = "org/repo#7";
const IDENTITIES = ["quota", "decision", "usage", "missing"];
const KEYS = ["first", "ignored", "first", "snow☃", "absent"];
const DEV = "9007199254740993";
const INO = "18446744073709551614";

function fixtureBytes(name: string): Buffer {
  return readFileSync(join(FIXTURE, name));
}

function stripTrailingNewline(bytes: Buffer): Buffer {
  return bytes.length > 0 && bytes[bytes.length - 1] === 10
    ? bytes.subarray(0, bytes.length - 1)
    : bytes;
}

function withCrlf(bytes: Buffer): Buffer {
  return Buffer.from(bytes.toString("utf8").replaceAll("\n", "\r\n"), "utf8");
}

function makeSource(id: number, stream: Source["stream"], path: string, bytes: Buffer): Source {
  return { id, stream, path, dev: DEV, ino: INO, stamp: "1", bytes };
}

function snapshotSources(): Source[] {
  return [
    makeSource(4, "decision", "rollup.jsonl", fixtureBytes("rollup.jsonl")),
    makeSource(3, "decision", "archive.jsonl", withCrlf(fixtureBytes("archive.jsonl"))),
    makeSource(2, "decision", "active.jsonl", stripTrailingNewline(fixtureBytes("active.jsonl"))),
    makeSource(1, "usage", "usage.jsonl", fixtureBytes("usage.jsonl")),
  ];
}

function makeSnapshot(sources: Source[], order: Snapshot["order"] = null): Snapshot {
  return {
    ledger: "fixture",
    generation: "g",
    revision: "r",
    boot: { kind: "test", value: "1" },
    order,
    sources,
  };
}

function openDb(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "projection-vectors-"));
  const db = openProjection(join(root, "db"));
  t.after(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  return db;
}

function assertLosslessSegmentIdentity(db: ReturnType<typeof openDb>) {
  const identity = db.prepare("SELECT dev,ino FROM segments LIMIT 1").get();
  assert.ok(identity);
  assert.equal(identity.dev, DEV);
  assert.equal(identity.ino, INO);
}

void test("long internal runs in cleanRef produce bounded keys", () => {
  const size = 1024 * 1024;
  const cases = [
    ["a" + "-".repeat(size) + "b", "a" + "-".repeat(63)],
    ["a" + " ".repeat(size) + "b", "a-b"],
    ["/a" + "/".repeat(size) + "b", "b"],
    ["/a" + "\\".repeat(size) + "b", "a-b"],
  ] as const;
  for (const [ref, expected] of cases) {
    assert.equal(cleanRef(ref), expected);
  }
});

void test("attempt order prefix stripping depends on order or usage sidecar", (t) => {
  const db = openDb(t);
  const attempts = fixtureBytes("attempts.jsonl");
  const expectedEntries = [
    { _ledger_order: 7, ref: RAW, repo: "new", event: "select" },
    { _ledger_order: 8, ref: RAW, repo: "new", event: "complete" },
    { _ledger_order: 9, ref: RAW, repo: "new", event: "complete" },
    { ref: RAW, _ledger_order: 10, repo: "new", event: "complete" },
    { _ledger_order: "11", ref: RAW, repo: "new", event: "complete" },
  ];
  const strippedDecisions = expectedEntries.map((entry) => ({
    ref: entry.ref,
    repo: entry.repo,
    event: entry.event,
  }));

  for (const sidecar of ["", ".order", ".usage.jsonl"] as const) {
    const sources = [makeSource(2, "decision", "attempts.jsonl", attempts)];
    if (sidecar === ".usage.jsonl") {
      sources.push(makeSource(1, "usage", "attempts.jsonl.usage.jsonl", Buffer.alloc(0)));
    }
    const order: Snapshot["order"] =
      sidecar === ".order" ? { mode: null, identity: "order", offset: 0, anchor: "" } : null;
    const index = refresh(db, makeSnapshot(sources, order));
    const attemptRows = index.attempt(RAW, "implementer", "new").rows.map((r) => r.entry);
    const expectedAttempts =
      sidecar === ""
        ? expectedEntries
        : [strippedDecisions[0], strippedDecisions[1], ...expectedEntries.slice(2)];
    assert.deepEqual(attemptRows, expectedAttempts, `sidecar=${sidecar}`);
    assert.deepEqual(
      index.decisionCandidates({ kind: "raw", ref: RAW }).rows.map((r) => r.entry),
      strippedDecisions,
    );
    assert.deepEqual(
      index.queryRef("org-repo#7").rows.map((r) => [r.position, r.entry]),
      strippedDecisions.map((entry, pos) => [pos, entry]),
    );
  }
});

void test("empty snapshot returns empty refs, attempts, decisions, identities and usage", (t) => {
  const db = openDb(t);
  const index = refresh(db, makeSnapshot([]));
  assert.deepEqual(index.queryRef(null).rows, []);
  assert.deepEqual(index.queryRef(RAW).rows, []);
  assert.deepEqual(index.attempt(RAW, "implementer", "new").rows, []);
  assert.deepEqual(index.decisionCandidates({ kind: "raw", ref: RAW }).rows, []);
  assert.deepEqual(
    IDENTITIES.map((key) => index.hasIdentity(key).found),
    [false, false, false, false],
  );
  const usage = index.usageKeys(KEYS, IDENTITIES);
  assert.equal(usage.total, 0);
  assert.deepEqual(usage.recorded, []);
  assert.deepEqual(usage.identities, []);
});

void test("multi-segment snapshot resolves refs, attempts and raw decisions with CRLF and EOF gaps", (t) => {
  const db = openDb(t);
  const index = refresh(db, makeSnapshot(snapshotSources()));
  assertLosslessSegmentIdentity(db);

  const refs: (string | null)[] = [
    null,
    RAW,
    "org-repo#7",
    "a-b",
    "item",
    "",
    "0123456789".repeat(6) + "0123",
    "hidden",
  ];
  const byRef = refs.map((key) => index.queryRef(key).rows.map((r) => [r.position, r.entry]));
  const rawRows: [number, Record<string, unknown>][] = [
    [0, { ref: RAW, repo: "old", event: "select", ts: "2099", idempotency_key: "decision" }],
    [1, { ref: RAW, repo: "old", event: "complete", status: "prior" }],
    [6, { ref: RAW, event: "custom", status: "one" }],
    [7, { ref: RAW, event: "custom", status: "one" }],
    [8, { ref: RAW, repo: "old", event: "select", role: "legacy", ts: "1900" }],
    [9, { ref: RAW, repo: "other", event: "complete", aliases: { other: "new" } }],
    [11, { ref: RAW, event: "custom", status: "two" }],
    [14, { ref: RAW, repo: "old", event: "complete", role: "reviewer" }],
    [15, { ref: RAW, repo: "new", event: "complete", role: "implementer" }],
  ];
  assert.deepEqual(byRef[0], [
    [17, { ref: " " }],
    [19, {}],
  ]);
  assert.deepEqual(byRef[1], []);
  assert.deepEqual(byRef[2], rawRows);
  assert.deepEqual(byRef[3], [
    [4, { ref: " /legacy/a b/ ", event: "note", text: "café" }],
    [10, { ref: "a!b", event: "note", text: 'quote" and \\ and \u2603' }],
    [13, { ref: "a b", event: "note" }],
    [21, { ref: "../a b", event: "note", text: "unterminated" }],
  ]);
  assert.deepEqual(byRef[4], [[16, { ref: "!!!" }]]);
  assert.deepEqual(byRef[5], []);
  assert.deepEqual(byRef[6], [
    [18, { ref: "0123456789012345678901234567890123456789012345678901234567890123456789" }],
  ]);
  assert.deepEqual(byRef[7], []);

  assert.deepEqual(
    index.decisionCandidates({ kind: "raw", ref: RAW }).rows.map((r) => r.entry),
    rawRows.map(([, entry]) => entry),
  );
  assert.deepEqual(
    index.attempt(RAW, "implementer", "new").rows.map((r) => r.entry),
    rawRows.filter((_, i) => [0, 1, 4, 5, 8].includes(i)).map(([, entry]) => entry),
  );
});

void test("legacy labels survive CR-only line endings and cleanRef boundary truncation", (t) => {
  const db = openDb(t);
  const cases: readonly (readonly [string, string | null])[] = [
    ["", null],
    ["  ", null],
    ["/a/b/", "b"],
    ["~/a/b", "b"],
    ["./legacy/b", "b"],
    ["../b", "b"],
    ["C:\\dir\\file", "C:-dir-file"],
    ["path/to/file", "path-to-file"],
    ["  #1...::@ ", "#1...::"],
    ["a".repeat(63) + "---b", "a".repeat(63) + "-"],
    ["🧪", "item"],
    ["\x1c./ab/c\x85", "c"],
    ["owner/repo#2", "owner-repo#2"],
    ["owner-repo#2", "owner-repo#2"],
    ["a--b", "a--b"],
    ["PR #123 - fix", "PR-#123---fix"],
    ["a:#._---b", "a:#._---b"],
    ["a-!?--b", "a----b"],
    ["--a---", "a"],
    ["-!?-", "item"],
    ["x---y! - z", "x---y---z"],
    ["a".repeat(62) + "--b", "a".repeat(62) + "--"],
    ["a".repeat(62) + "-!b", "a".repeat(62) + "--"],
    ["a".repeat(62) + "---", "a".repeat(62)],
    ["a".repeat(63) + "--b", "a".repeat(63) + "-"],
    ["a".repeat(63) + "-!b", "a".repeat(63) + "-"],
    ["a".repeat(63) + "---", "a".repeat(63)],
    ["a".repeat(64) + "--b", "a".repeat(64)],
    ["a".repeat(64) + "-!b", "a".repeat(64)],
    ["a".repeat(64) + "---", "a".repeat(64)],
  ];
  const bytes = Buffer.from(cases.map(([ref]) => JSON.stringify({ ref })).join("\r"), "utf8");
  const index = refresh(db, makeSnapshot([makeSource(1, "decision", "legacy.jsonl", bytes)]));
  const expected = new Map<string | null, [number, { ref: string }][]>();
  for (const [i, [label, key]] of cases.entries()) {
    const list = expected.get(key) ?? [];
    list.push([i, { ref: label }]);
    expected.set(key, list);
  }
  for (const [key, rows] of expected) {
    assert.deepEqual(
      index.queryRef(key).rows.map((r) => [r.position, r.entry]),
      rows,
      `key=${String(key)}`,
    );
  }
});

void test("multi-segment usage counts, deduplicated keys and identities match with and without hash collisions", (t) => {
  const db = openDb(t);
  const sources = snapshotSources();
  for (const collision of [false, true]) {
    const hash = collision ? () => digest("collision") : digest;
    const index = refresh(db, makeSnapshot(sources), hash);
    assert.deepEqual(
      IDENTITIES.map((key) => index.hasIdentity(key).found),
      [true, true, true, false],
    );
    assert.deepEqual(index.usageKeys(KEYS, IDENTITIES), {
      generation: "g",
      revision: "r",
      total: 5,
      recorded: ["first", "snow☃"],
      identities: ["quota", "decision", "usage"],
    });
  }
});

void test("invalid UTF-8 bytes trigger ScannerRequired", (t) => {
  const db = openDb(t);
  const bytes = Buffer.concat([Buffer.from('{"ref":"a"}\n', "utf8"), Buffer.from([0xff])]);
  assert.throws(
    () => refresh(db, makeSnapshot([makeSource(1, "decision", "bad.jsonl", bytes)])),
    ScannerRequired,
  );
});
