import assert from "node:assert/strict";
import { test } from "node:test";

import fc from "fast-check";

import {
  encode,
  HOST_REPO,
  LocalShardBackend,
  LOG_FILE,
  monthOfHlc,
  readSnapshot,
  repoSlug,
  SHARD_DEFAULTS,
  sealAllShards,
  sealShard,
  shardDir,
  SNAPSHOT_DIR,
  SNAPSHOT_SCHEMA,
  snapshotPath,
  snapshotSummary,
  validMonth,
  verifySnapshot,
  type ShardId,
  type ShardRecord,
} from "./entry.ts";
import { MemoryFs } from "./memory-fs.test.ts";

const hint = (needle: string) => (error: unknown) =>
  error instanceof Error && error.message.includes(needle);
const settings = { ...SHARD_DEFAULTS, layout: "sharded" as const };
const root = "/root";

const jan = Date.UTC(2026, 0, 15, 12, 0, 0);
const feb = Date.UTC(2026, 1, 10, 8, 30, 0);
const mar = Date.UTC(2026, 2, 1, 0, 0, 0);

function makeBackend(fs: MemoryFs, startMs: number, host = "h1"): LocalShardBackend {
  let tick = startMs;
  return new LocalShardBackend({ root, host, fs, settings, now: () => tick++ });
}

void test("validMonth and monthOfHlc accept UTC YYYY-MM only", () => {
  assert.equal(validMonth("2026-01"), true);
  assert.equal(validMonth("2026-12"), true);
  for (const bad of ["", "2026-00", "2026-13", "2026-1", "26-01", "2026/01", "2026-01-01"])
    assert.equal(validMonth(bad), false);
  assert.equal(monthOfHlc(encode({ wall: jan, counter: 0, node: "h1" })), "2026-01");
  assert.equal(monthOfHlc(encode({ wall: mar, counter: 0, node: "h1" })), "2026-03");
  assert.throws(() => monthOfHlc("bad"), RangeError);
});

void test("snapshotSummary is deterministic regardless of input order", () => {
  const shard: ShardId = { host: "h1", repo: repoSlug("org/repo") };
  const recordArb = fc.record({
    wall: fc.integer({ min: Date.UTC(2026, 0, 1), max: Date.UTC(2026, 0, 31, 23, 59, 59) }),
    counter: fc.integer({ min: 0, max: 50 }),
    node: fc.constantFrom("h1", "h2"),
    event: fc.constantFrom("scope", "review-round", "land"),
    n: fc.integer({ min: 0, max: 100 }),
  });
  fc.assert(
    fc.property(
      fc.array(recordArb, { minLength: 1, maxLength: 20 }),
      fc.integer(),
      (rows, seed) => {
        const records: ShardRecord[] = rows.map(({ wall, counter, node, event, n }) => ({
          hlc: encode({ wall, counter, node }),
          event,
          n,
        }));
        const shuffled = fc.sample(fc.shuffledSubarray(records, { minLength: records.length }), {
          seed,
          numRuns: 1,
        })[0];
        const digest = (bytes: Uint8Array) => new MemoryFs().digest(bytes);
        const a = snapshotSummary(shard, "2026-01", records, digest);
        const b = snapshotSummary(shard, "2026-01", shuffled ?? records, digest);
        assert.deepEqual(a, b);
        assert.equal(a.schema, SNAPSHOT_SCHEMA);
        assert.equal(a.count, records.length);
        assert.equal(a.sealedUpToHlc, a.lastHlc);
        assert.ok(a.firstHlc <= a.lastHlc);
      },
    ),
    { numRuns: 100 },
  );
});

void test("sealShard seals months strictly before cutoff and is idempotent", () => {
  const fs = new MemoryFs();
  const shard: ShardId = { host: "h1", repo: repoSlug("org/app") };
  makeBackend(fs, jan).append(shard, [
    { event: "scope", n: 1 },
    { kind: "review", n: 2 },
  ]);
  makeBackend(fs, feb).append(shard, [{ event: "land", n: 3 }]);
  makeBackend(fs, mar).append(shard, [{ n: 4 }]);

  const durable = { ...settings, durable: true };
  const first = sealShard({ root, host: "h1", fs, settings: durable, shard, before: "2026-03" });
  assert.deepEqual(
    first.sealed.map((snap) => snap.month),
    ["2026-01", "2026-02"],
  );
  assert.deepEqual(first.skipped, []);
  const janPath = snapshotPath(root, shard, "2026-01");
  assert.equal(janPath, `${shardDir(root, shard)}/${SNAPSHOT_DIR}/events-2026-01.snap.json`);
  const firstSnap = first.sealed[0];
  assert.ok(firstSnap !== undefined);
  assert.equal(firstSnap.count, 2);
  assert.deepEqual(firstSnap.byKind, { review: 1, scope: 1 });
  assert.ok(fs.synced.includes(`${shardDir(root, shard)}/${SNAPSHOT_DIR}`));

  // March is not sealed because it is not strictly before 2026-03.
  assert.equal(readSnapshot(fs, snapshotPath(root, shard, "2026-03")), undefined);
  assert.deepEqual(verifySnapshot(fs, janPath), { ok: true, snapshot: firstSnap });

  // Second run skips already-sealed matching snapshots without overwriting them.
  const second = sealShard({ root, host: "h1", fs, settings: durable, shard, before: "2026-03" });
  assert.deepEqual(second.sealed, []);
  assert.deepEqual(second.skipped, ["2026-01", "2026-02"]);
});

void test("sealShard ignores torn lines and refuses peer shards or bad months", () => {
  const fs = new MemoryFs();
  const shard: ShardId = { host: "h1", repo: "r" };
  makeBackend(fs, jan).append(shard, [{ event: "a" }]);
  fs.appendRaw(`${shardDir(root, shard)}/${LOG_FILE}`, '{"hlc":"0000000000ff-0000-h1","n":');
  makeBackend(fs, feb).append(shard, [{ event: "b" }]);

  const res = sealShard({ root, host: "h1", fs, settings, shard, before: "2026-02" });
  assert.deepEqual(
    res.sealed.map((snap) => [snap.month, snap.count]),
    [["2026-01", 1]],
  );
  assert.throws(
    () =>
      sealShard({
        root,
        host: "h1",
        fs,
        settings,
        shard: { host: "h2", repo: "r" },
        before: "2026-02",
      }),
    hint("read-only"),
  );
  assert.throws(
    () => sealShard({ root, host: "h1", fs, settings, shard, before: "2026-13" }),
    hint("YYYY-MM"),
  );
});

void test("sealShard and verifySnapshot fail closed on tampered or mismatched snapshots", () => {
  const fs = new MemoryFs();
  const shard: ShardId = { host: "h1", repo: "r" };
  makeBackend(fs, jan).append(shard, [{ event: "scope" }]);
  sealShard({ root, host: "h1", fs, settings, shard, before: "2026-02" });

  const path = snapshotPath(root, shard, "2026-01");
  const node = fs.nodes.get(path);
  assert.ok(node !== undefined);
  const tampered = JSON.parse(fs.text(path)) as Record<string, unknown>;
  tampered.count = 99;
  node.data = new TextEncoder().encode(`${JSON.stringify(tampered)}\n`);

  const check = verifySnapshot(fs, path);
  assert.equal(check.ok, false);
  assert.throws(
    () => sealShard({ root, host: "h1", fs, settings, shard, before: "2026-02" }),
    hint("Snapshot mismatch"),
  );
});

void test("sealShard fails closed when an existing valid snapshot disagrees with the log", () => {
  const fs = new MemoryFs();
  const shard: ShardId = { host: "h1", repo: "r" };
  makeBackend(fs, jan).append(shard, [{ event: "a" }]);
  sealShard({ root, host: "h1", fs, settings, shard, before: "2026-02" });
  // Append another record into the already-sealed month (e.g. skewed clock).
  makeBackend(fs, jan + 10_000).append(shard, [{ event: "b" }]);
  assert.throws(
    () => sealShard({ root, host: "h1", fs, settings, shard, before: "2026-02" }),
    hint("Snapshot mismatch"),
  );
});

void test("sealAllShards seals only local host shards across repos", () => {
  const fs = new MemoryFs();
  makeBackend(fs, jan, "h1").append({ host: "h1", repo: HOST_REPO }, [{ event: "hb" }]);
  makeBackend(fs, jan, "h1").append({ host: "h1", repo: repoSlug("a/b") }, [{ event: "scope" }]);
  makeBackend(fs, jan, "h2").append({ host: "h2", repo: repoSlug("a/b") }, [{ event: "peer" }]);

  const results = sealAllShards({ root, host: "h1", fs, settings, before: "2026-02" });
  assert.deepEqual(
    results.map((r) => [r.shard, r.sealed.map((s) => s.month)]),
    [
      [`h1/${HOST_REPO}`, ["2026-01"]],
      ["h1/a+b", ["2026-01"]],
    ],
  );
  assert.equal(
    readSnapshot(fs, snapshotPath(root, { host: "h2", repo: "a+b" }, "2026-01")),
    undefined,
  );
});

void test("snapshotSummary and readSnapshot preserve event __proto__ in byKind", () => {
  const fs = new MemoryFs();
  const shard: ShardId = { host: "h1", repo: "r" };
  makeBackend(fs, jan).append(shard, [
    { event: "__proto__", n: 1 },
    { event: "scope", n: 2 },
  ]);
  const res = sealShard({ root, host: "h1", fs, settings, shard, before: "2026-02" });
  const snap = res.sealed[0];
  assert.ok(snap !== undefined);
  assert.equal(Object.hasOwn(snap.byKind, "__proto__"), true);
  assert.equal(snap.byKind["__proto__"], 1);
  assert.equal(snap.byKind.scope, 1);
  assert.ok(Object.getPrototypeOf(snap.byKind) === Object.prototype);

  const check = verifySnapshot(fs, snapshotPath(root, shard, "2026-01"));
  assert.equal(check.ok, true);
  assert.equal(Object.hasOwn(check.snapshot.byKind, "__proto__"), true);
  assert.equal(check.snapshot.byKind["__proto__"], 1);
  assert.equal(check.snapshot.byKind.scope, 1);
});

void test("sealAllShards isolates corrupt shard errors and continues sealing others", () => {
  const fs = new MemoryFs();
  const bad: ShardId = { host: "h1", repo: "a-bad" };
  const good: ShardId = { host: "h1", repo: "b-good" };
  makeBackend(fs, jan).append(bad, [{ event: "x" }]);
  makeBackend(fs, jan).append(good, [{ event: "y" }]);
  sealShard({ root, host: "h1", fs, settings, shard: bad, before: "2026-02" });
  const badPath = snapshotPath(root, bad, "2026-01");
  const badNode = fs.nodes.get(badPath);
  assert.ok(badNode !== undefined);
  badNode.data = new TextEncoder().encode("{not-json\n");

  const results = sealAllShards({ root, host: "h1", fs, settings, before: "2026-02" });
  assert.equal(results.length, 2);
  const badRes = results.find((r) => r.shard === "h1/a-bad");
  const goodRes = results.find((r) => r.shard === "h1/b-good");
  assert.equal(badRes?.error?.includes("action:"), true);
  assert.deepEqual(badRes.sealed, []);
  assert.equal(goodRes?.error, undefined);
  assert.deepEqual(
    goodRes?.sealed.map((s) => s.month),
    ["2026-01"],
  );
});

void test("sealAllShards validates before with no shards and refuses open UTC month by default", () => {
  const empty = new MemoryFs();
  assert.throws(
    () => sealAllShards({ root, host: "h1", fs: empty, settings, before: "bad" }),
    hint("YYYY-MM"),
  );
  const now = () => Date.UTC(2026, 2, 15, 0, 0, 0);
  assert.throws(
    () => sealAllShards({ root, host: "h1", fs: empty, settings, before: "2026-04", now }),
    hint("open UTC month"),
  );
  assert.deepEqual(
    sealAllShards({
      root,
      host: "h1",
      fs: empty,
      settings,
      before: "2026-04",
      now,
      allowOpenMonth: true,
    }),
    [],
  );
  assert.deepEqual(
    sealAllShards({ root, host: "h1", fs: empty, settings, before: "2026-03", now }),
    [],
  );
});

void test("monthOfHlc fails closed for years >= 10000", () => {
  const y10000 = Date.UTC(10000, 0, 1, 0, 0, 0);
  assert.throws(
    () => monthOfHlc(encode({ wall: y10000, counter: 0, node: "h1" })),
    hint("0000-9999"),
  );
});

void test("verifySnapshot rejects filename month mismatch, extra fields, and symlinked snapshots dir", () => {
  const fs = new MemoryFs();
  const shard: ShardId = { host: "h1", repo: "r" };
  makeBackend(fs, jan).append(shard, [{ event: "scope" }]);
  sealShard({ root, host: "h1", fs, settings, shard, before: "2026-02" });
  const janPath = snapshotPath(root, shard, "2026-01");
  const febPath = snapshotPath(root, shard, "2026-02");
  const original = fs.text(janPath);

  // Filename month mismatch.
  const janNode = fs.nodes.get(janPath);
  assert.ok(janNode !== undefined);
  fs.add(febPath, "file", 0o600, { data: janNode.data });
  const mismatch = verifySnapshot(fs, febPath);
  assert.equal(mismatch.ok, false);
  assert.ok(mismatch.reason.includes("month"));

  // Unknown extra field.
  const withExtra = JSON.parse(original) as Record<string, unknown>;
  withExtra.extra = true;
  janNode.data = new TextEncoder().encode(`${JSON.stringify(withExtra)}\n`);
  const extraCheck = verifySnapshot(fs, janPath);
  assert.equal(extraCheck.ok, false);
  assert.ok(extraCheck.reason.includes("Unknown"));

  // Symlinked snapshots/ directory.
  const snapDir = `${shardDir(root, shard)}/${SNAPSHOT_DIR}`;
  fs.nodes.set(snapDir, {
    kind: "symlink",
    uid: fs.uid,
    mode: 0o777,
    nlink: 1,
    inode: 9999,
    data: new Uint8Array(),
  });
  const symCheck = verifySnapshot(fs, janPath);
  assert.equal(symCheck.ok, false);
  assert.ok(symCheck.reason.includes("Unsafe shard path"));
});

void test("sealShard holds the shard lock during seal", () => {
  const fs = new MemoryFs();
  const shard: ShardId = { host: "h1", repo: "r" };
  makeBackend(fs, jan).append(shard, [{ event: "scope" }]);
  const lockPath = `${shardDir(root, shard)}/events.lock.sqlite`;
  const locksBefore = fs.locks;
  sealShard({ root, host: "h1", fs, settings, shard, before: "2026-02" });
  assert.equal(fs.locks, locksBefore + 1);

  fs.held.add(lockPath);
  try {
    assert.throws(
      () => sealShard({ root, host: "h1", fs, settings, shard, before: "2026-02" }),
      hint("Cannot lock shard"),
    );
  } finally {
    fs.held.delete(lockPath);
  }
});

void test("sealShard fsyncs the snapshot file and its directory when durable", () => {
  const fs = new MemoryFs();
  const shard: ShardId = { host: "h1", repo: "r" };
  makeBackend(fs, jan).append(shard, [{ event: "scope" }]);
  fs.synced.length = 0;

  sealShard({
    root,
    host: "h1",
    fs,
    settings: { ...settings, durable: true },
    shard,
    before: "2026-02",
  });
  const snapPath = snapshotPath(root, shard, "2026-01");
  const snapNode = fs.nodes.get(snapPath);
  assert.ok(snapNode !== undefined);
  assert.ok(fs.synced.includes(`fd:${snapNode.inode}`));
  assert.ok(fs.synced.includes(`${shardDir(root, shard)}/${SNAPSHOT_DIR}`));
});

void test("sealShard creates snapshots dir with 0700 via privateDir and refuses unsafe dir", () => {
  const fs = new MemoryFs();
  const shard: ShardId = { host: "h1", repo: "r" };
  makeBackend(fs, jan).append(shard, [{ event: "scope" }]);
  sealShard({ root, host: "h1", fs, settings, shard, before: "2026-02" });
  const snapDir = `${shardDir(root, shard)}/${SNAPSHOT_DIR}`;
  assert.equal(fs.nodes.get(snapDir)?.mode, 0o700);

  const other = new MemoryFs();
  const s2: ShardId = { host: "h1", repo: "r2" };
  makeBackend(other, jan).append(s2, [{ event: "scope" }]);
  other.add(`${shardDir(root, s2)}/${SNAPSHOT_DIR}`, "directory", 0o755);
  assert.throws(
    () => sealShard({ root, host: "h1", fs: other, settings, shard: s2, before: "2026-02" }),
    hint("group or other access"),
  );
});

void test("sealShard refuses an open UTC month unless allowOpenMonth is true", () => {
  const fs = new MemoryFs();
  const shard: ShardId = { host: "h1", repo: "r" };
  const march = Date.parse("2026-03-15T00:00:00.000Z");
  makeBackend(fs, march).append(shard, [{ event: "scope" }]);
  assert.throws(
    () =>
      sealShard({
        root,
        host: "h1",
        fs,
        settings,
        shard,
        before: "2026-04",
        now: () => march,
        allowOpenMonth: false,
      }),
    hint("open"),
  );
  const allowed = sealShard({
    root,
    host: "h1",
    fs,
    settings,
    shard,
    before: "2026-04",
    now: () => march,
    allowOpenMonth: true,
  });
  assert.deepEqual(
    allowed.sealed.map((snap) => snap.month),
    ["2026-03"],
  );
});
