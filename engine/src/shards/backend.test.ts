import assert from "node:assert/strict";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import fc from "fast-check";

import {
  HlcDriftError,
  HOST_REPO,
  highWater,
  LocalShardBackend,
  LOCK_FILE,
  LOG_FILE,
  nodeShardFs,
  repoSlug,
  resolveShardSettings,
  SHARD_DEFAULTS,
  shardDir,
  shardedBackend,
  ShardRewrittenError,
  type BackendOptions,
  type ShardId,
  type Watermark,
} from "./entry.ts";

const hint = (needle: string) => (error: unknown) =>
  error instanceof Error && error.message.includes(needle);
const settings = { ...SHARD_DEFAULTS, layout: "sharded" as const, lockTimeoutMs: 20 };

function withRoot(body: (root: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), "ao-shards-"));
  try {
    body(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function backend(root: string, extra: Partial<BackendOptions> = {}): LocalShardBackend {
  let tick = 1_700_000_000_000;
  return new LocalShardBackend({
    root,
    host: "h1",
    fs: nodeShardFs,
    settings,
    now: () => tick++,
    ...extra,
  });
}

const logPath = (root: string, shard: ShardId) => `${shardDir(root, shard)}/${LOG_FILE}`;

void test("appends keep per-shard order and resume from watermarks", () => {
  const repos = ["a+one", "b+two", HOST_REPO];
  const ops = fc.array(fc.tuple(fc.constantFrom(...repos), fc.integer({ min: 0, max: 3 })), {
    maxLength: 25,
  });
  fc.assert(
    fc.property(ops, (plan) =>
      withRoot((root) => {
        const store = backend(root);
        const expected = new Map<string, number[]>();
        const marks = new Map<string, Watermark>();
        plan.forEach(([repo, size], step) => {
          const bodies = Array.from({ length: size }, (_, index) => ({ step, index }));
          store.append({ host: "h1", repo }, bodies);
          expected.set(repo, [...(expected.get(repo) ?? []), ...bodies.map(() => step)]);
          const shard = { host: "h1", repo };
          const page = store.read(shard, marks.get(repo));
          marks.set(repo, page.watermark);
        });
        for (const [repo, steps] of expected) {
          const { entries, torn, watermark } = store.read({ host: "h1", repo });
          assert.deepEqual(torn, []);
          assert.deepEqual(
            entries.map((entry) => entry.record.step),
            steps,
          );
          const stamps = entries.map((entry) => entry.record.hlc);
          assert.deepEqual(stamps, [...stamps].sort());
          assert.equal(new Set(stamps).size, stamps.length);
          assert.deepEqual(marks.get(repo), watermark);
        }
        const found = store.discover().map((shard) => shard.repo);
        assert.deepEqual(
          found,
          [...expected.entries()]
            .filter(([, s]) => s.length > 0)
            .map(([r]) => r)
            .sort(),
        );
      }),
    ),
    { numRuns: 100 },
  );
});

void test("writers with skewed clocks on one shard still append ascending stamps", () =>
  withRoot((root) => {
    const shard = { host: "h1", repo: repoSlug("owner/name") };
    const ahead = backend(root);
    const behind = backend(root, { now: () => 5 });
    ahead.append(shard, [{ n: 1 }, { n: 2 }]);
    behind.append(shard, [{ n: 3 }]);
    ahead.append(shard, [{ n: 4 }]);
    const stamps = behind.read(shard).entries.map((entry) => entry.record.hlc);
    assert.equal(stamps.length, 4);
    assert.deepEqual(stamps, [...stamps].sort());
    assert.throws(() => ahead.append({ host: "h2", repo: "x" }, [{}]), hint("read-only"));
    assert.throws(() => ahead.append(shard, [{ hlc: "forged" }]), hint("must not carry hlc"));
    assert.deepEqual(ahead.append(shard, []), { stamps: [], offset: -1 });
  }));

void test("a torn trailing line is not consumed, then sealed by the next append", () =>
  withRoot((root) => {
    const shard = { host: "h1", repo: "r" };
    const store = backend(root);
    store.append(shard, [{ n: 1 }]);
    const path = logPath(root, shard);
    appendFileSync(path, '{"hlc":"0000000000ff-0000-h1","n":');
    const first = store.read(shard);
    assert.deepEqual(
      first.entries.map((entry) => entry.record.n),
      [1],
    );
    assert.deepEqual(first.torn, []);
    const { offset } = store.append(shard, [{ n: 2 }]);
    const after = store.read(shard, first.watermark);
    assert.equal(after.torn.length, 1);
    assert.equal(after.torn[0], first.watermark.offset);
    assert.deepEqual(
      after.entries.map((entry) => [entry.offset, entry.record.n]),
      [[offset, 2]],
    );
    assert.ok(after.entries[0] !== undefined && after.entries[0].record.hlc > first.watermark.hlc);
    assert.equal(highWater([first.watermark, after.watermark]), after.watermark.hlc);
  }));

void test("an unsealed complete record stays torn and never lowers later stamps", () =>
  withRoot((root) => {
    const shard = { host: "h1", repo: "r" };
    const path = logPath(root, shard);
    backend(root).append(shard, [{ n: 1 }]);
    appendFileSync(path, '{"hlc":"000001000000-0000-h1","n":2}');
    const late = backend(root, { now: () => 5 });
    const { offset } = late.append(shard, [{ n: 3 }]);
    const { entries, torn } = late.read(shard);
    const stamps = entries.map((entry) => entry.record.hlc);
    assert.deepEqual(stamps, [...stamps].sort());
    assert.deepEqual(entries.map((entry) => [entry.offset, entry.record.n]).slice(1), [
      [offset, 3],
    ]);
    assert.equal(torn.length, 1);
  }));

void test("a watermark fails closed when its shard log is replaced", () =>
  withRoot((root) => {
    const shard = { host: "h1", repo: "r" };
    const store = backend(root);
    store.append(shard, [{ n: 1 }]);
    const mark = store.read(shard).watermark;
    const path = logPath(root, shard);
    writeFileSync(`${path}.new`, '{"hlc":"000000000001-0000-h1","n":9}\n');
    renameSync(`${path}.new`, path);
    assert.throws(() => store.read(shard, mark), ShardRewrittenError);
    assert.throws(() => store.read({ host: "h1", repo: "other" }, mark), hint("another shard"));
  }));

void test("a symlinked shard lock is refused without touching its target", () =>
  withRoot((root) => {
    const shard = { host: "h1", repo: "r" };
    const lock = `${shardDir(root, shard)}/${LOCK_FILE}`;
    const store = backend(root);
    mkdirSync(shardDir(root, shard), { recursive: true });
    const dangling = join(root, "dangling-target");
    symlinkSync(dangling, lock);
    assert.throws(() => store.append(shard, [{ n: 1 }]), hint("Unsafe shard lock"));
    assert.equal(existsSync(dangling), false);
    rmSync(lock);
    const target = join(root, "existing-target");
    writeFileSync(target, "keep", { mode: 0o600 });
    symlinkSync(target, lock);
    assert.throws(() => store.append(shard, [{ n: 1 }]), hint("Unsafe shard lock"));
    assert.equal(readFileSync(target, "utf8"), "keep");
    rmSync(lock);
    assert.equal(store.append(shard, [{ n: 1 }]).stamps.length, 1);
  }));

void test("a held shard lock blocks only that shard", () =>
  withRoot((root) => {
    const store = backend(root);
    const hot = { host: "h1", repo: "hot" };
    const cold = { host: "h1", repo: "cold" };
    store.append(hot, [{ n: 0 }]);
    nodeShardFs.lock(`${shardDir(root, hot)}/${LOCK_FILE}`, settings, () => {
      assert.equal(store.append(cold, [{ n: 1 }]).stamps.length, 1);
      assert.throws(() => store.append(hot, [{ n: 2 }]), hint("Cannot lock shard"));
    });
    assert.equal(store.append(hot, [{ n: 3 }]).stamps.length, 1);
    assert.deepEqual(
      store.read(hot).entries.map((entry) => entry.record.n),
      [0, 3],
    );
  }));

void test("split layout keeps today's storage and durable appends work", () =>
  withRoot((root) => {
    const options = { root, host: "h1", fs: nodeShardFs, settings: SHARD_DEFAULTS, now: Date.now };
    assert.equal(shardedBackend(options), undefined);
    const durable = resolveShardSettings({ layout: "sharded", durability: "on" });
    const store = shardedBackend({ ...options, settings: durable });
    assert.ok(store !== undefined);
    store.append({ host: "h1", repo: "r" }, [{ n: 1 }]);
    assert.equal(store.read({ host: "h1", repo: "r" }).entries.length, 1);
    store.observe("000000000001-0000-peer");
    assert.throws(() => store.observe("7fffffffffff-0000-peer"), HlcDriftError);
    assert.throws(() => store.observe("not-a-stamp"), RangeError);
  }));
