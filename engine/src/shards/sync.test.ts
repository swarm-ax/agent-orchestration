import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import fc from "fast-check";

import {
  createDirTransport,
  createGitTransport,
  LocalShardBackend,
  LOCK_FILE,
  LOG_FILE,
  nodeShardFs,
  readSnapshot,
  repoSlug,
  SHARD_DEFAULTS,
  sealShard,
  shardDir,
  SNAPSHOT_DIR,
  snapshotPath,
  syncBidirectional,
  syncPull,
  syncPush,
  verifySnapshot,
  type ShardId,
} from "./entry.ts";
import { MemoryFs } from "./memory-fs.test.ts";

const settings = { ...SHARD_DEFAULTS, layout: "sharded" as const, durable: true };
const jan = Date.UTC(2026, 0, 15, 12, 0, 0);
const feb = Date.UTC(2026, 1, 10, 8, 30, 0);

function makeBackend(fs: MemoryFs, root: string, host: string, startMs: number): LocalShardBackend {
  let tick = startMs;
  return new LocalShardBackend({ root, host, fs, settings, now: () => tick++ });
}

void test("dir sync pushes local shards only, pulls peer shards only, and never copies lock files", () => {
  const localFs = new MemoryFs();
  const peerFs = new MemoryFs();
  const root = "/root";
  const repo = repoSlug("org/app");
  const h1Shard: ShardId = { host: "h1", repo };
  const h2Shard: ShardId = { host: "h2", repo };

  makeBackend(localFs, root, "h1", jan).append(h1Shard, [{ event: "scope", n: 1 }]);
  makeBackend(peerFs, root, "h2", jan).append(h2Shard, [{ event: "review", n: 2 }]);
  sealShard({ root, host: "h1", fs: localFs, settings, shard: h1Shard, before: "2026-02" });
  sealShard({ root, host: "h2", fs: peerFs, settings, shard: h2Shard, before: "2026-02" });

  const transport = createDirTransport(peerFs, root, true);
  const pushed = syncPush({ root, host: "h1", fs: localFs, settings, transport });
  assert.deepEqual(pushed.errors, []);
  assert.deepEqual(pushed.logsUpdated, ["h1/org+app"]);
  assert.deepEqual(pushed.snapshotsUpdated, ["h1/org+app/2026-01"]);
  // Lock file must never be synced.
  assert.equal(peerFs.lstat(`${shardDir(root, h1Shard)}/${LOCK_FILE}`), undefined);

  const observed: string[] = [];
  const pulled = syncPull({
    root,
    host: "h1",
    fs: localFs,
    settings,
    transport,
    observe: (hlc) => observed.push(hlc),
  });
  assert.deepEqual(pulled.errors, []);
  assert.deepEqual(pulled.logsUpdated, ["h2/org+app"]);
  assert.deepEqual(pulled.snapshotsUpdated, ["h2/org+app/2026-01"]);
  assert.equal(observed.length, 1);
  assert.equal(localFs.lstat(`${shardDir(root, h2Shard)}/${LOCK_FILE}`), undefined);
  assert.equal(verifySnapshot(localFs, snapshotPath(root, h2Shard, "2026-01")).ok, true);

  // Re-running sync is idempotent (no duplicate bytes or rewrites).
  const pushedAgain = syncPush({ root, host: "h1", fs: localFs, settings, transport });
  const pulledAgain = syncPull({ root, host: "h1", fs: localFs, settings, transport });
  assert.deepEqual(pushedAgain.logsUpdated, []);
  assert.deepEqual(pushedAgain.snapshotsUpdated, []);
  assert.deepEqual(pulledAgain.logsUpdated, []);
  assert.deepEqual(pulledAgain.snapshotsUpdated, []);
});

void test("dir sync appends only the new tail bytes and fails closed on rewritten peer logs", () => {
  const localFs = new MemoryFs();
  const peerFs = new MemoryFs();
  const root = "/root";
  const good: ShardId = { host: "h2", repo: "good" };
  const bad: ShardId = { host: "h3", repo: "bad" };

  makeBackend(peerFs, root, "h2", jan).append(good, [{ event: "a" }]);
  makeBackend(peerFs, root, "h3", jan).append(bad, [{ event: "x" }]);
  const transport = createDirTransport(peerFs, root, true);
  assert.deepEqual(syncPull({ root, host: "h1", fs: localFs, settings, transport }).errors, []);

  // Append new valid records to h2; rewrite h3 incompatibly.
  makeBackend(peerFs, root, "h2", feb).append(good, [{ event: "b" }]);
  const badLogPath = `${shardDir(root, bad)}/${LOG_FILE}`;
  const badNode = peerFs.nodes.get(badLogPath);
  assert.ok(badNode !== undefined);
  badNode.data = new TextEncoder().encode(
    `${JSON.stringify({ hlc: "000000000001-0000-h3", event: "rewritten" })}\n`,
  );

  const res = syncPull({ root, host: "h1", fs: localFs, settings, transport });
  assert.deepEqual(res.logsUpdated, ["h2/good"]);
  assert.equal(res.errors.length, 1);
  assert.equal(res.errors[0]?.shard, "h3/bad");
  assert.equal(res.errors[0].reason.includes("action:"), true);

  const read = makeBackend(localFs, root, "h1", feb).read(good);
  assert.deepEqual(
    read.entries.map((e) => e.record.event),
    ["a", "b"],
  );
});

void test("dir sync refuses tampered snapshots without corrupting healthy peers", () => {
  const localFs = new MemoryFs();
  const peerFs = new MemoryFs();
  const root = "/root";
  const shard: ShardId = { host: "h2", repo: "r" };

  makeBackend(peerFs, root, "h2", jan).append(shard, [{ event: "scope" }]);
  sealShard({ root, host: "h2", fs: peerFs, settings, shard, before: "2026-02" });
  const snapPath = snapshotPath(root, shard, "2026-01");
  const node = peerFs.nodes.get(snapPath);
  assert.ok(node !== undefined);
  const tampered = JSON.parse(peerFs.text(snapPath)) as Record<string, unknown>;
  tampered.count = 42;
  node.data = new TextEncoder().encode(`${JSON.stringify(tampered)}\n`);

  const transport = createDirTransport(peerFs, root, true);
  const res = syncPull({ root, host: "h1", fs: localFs, settings, transport });
  assert.equal(res.errors.length, 1);
  assert.equal(res.errors[0]?.reason.includes("Snapshot"), true);
  assert.equal(readSnapshot(localFs, snapPath), undefined);
});

void test("dir sync refuses symlinked peer snapshot dir", () => {
  const localFs = new MemoryFs();
  const peerFs = new MemoryFs();
  const root = "/root";
  const shard: ShardId = { host: "h2", repo: "r" };
  makeBackend(peerFs, root, "h2", jan).append(shard, [{ event: "scope" }]);
  const snapDir = `${shardDir(root, shard)}/${SNAPSHOT_DIR}`;
  peerFs.nodes.set(snapDir, {
    kind: "symlink",
    uid: peerFs.uid,
    mode: 0o777,
    nlink: 1,
    inode: 8888,
    data: new Uint8Array(),
  });
  const transport = createDirTransport(peerFs, root, true);
  const res = syncPull({ root, host: "h1", fs: localFs, settings, transport });
  assert.equal(res.errors.length, 1);
  assert.equal(res.errors[0]?.reason.includes("Unsafe shard path"), true);
});

void test("500x4-host CRDT convergence: arbitrary sync order yields identical shard logs", () => {
  const hosts = ["h1", "h2", "h3", "h4"] as const;
  const root = "/root";
  const repo = "org+repo";
  const opArb = fc.record({
    host: fc.constantFrom(...hosts),
    event: fc.constantFrom("scope", "review", "land", "hb"),
    n: fc.integer({ min: 0, max: 1000 }),
  });
  const pairArb = fc.tuple(fc.constantFrom(...hosts), fc.constantFrom(...hosts));

  fc.assert(
    fc.property(
      fc.array(opArb, { minLength: 1, maxLength: 12 }),
      fc.array(pairArb, { minLength: 1, maxLength: 8 }),
      (ops, pairs) => {
        const fsByHost = new Map<string, MemoryFs>();
        const backendByHost = new Map<string, LocalShardBackend>();
        for (const host of hosts) {
          const fs = new MemoryFs();
          fsByHost.set(host, fs);
          backendByHost.set(host, makeBackend(fs, root, host, jan));
        }
        for (const op of ops) {
          backendByHost
            .get(op.host)
            ?.append({ host: op.host, repo }, [{ event: op.event, n: op.n }]);
        }
        // Perform random pairwise pulls first.
        for (const [src, dst] of pairs) {
          if (src === dst) continue;
          const srcFs = fsByHost.get(src);
          const dstFs = fsByHost.get(dst);
          if (srcFs === undefined || dstFs === undefined) continue;
          const res = syncPull({
            root,
            host: dst,
            fs: dstFs,
            settings,
            transport: createDirTransport(srcFs, root, false),
          });
          assert.deepEqual(res.errors, []);
        }
        // Complete gossip via a shared hub so every host observes every other host.
        const hub = new MemoryFs();
        const hubTransport = createDirTransport(hub, root, false);
        for (const host of hosts) {
          const fs = fsByHost.get(host);
          if (fs === undefined) continue;
          assert.deepEqual(
            syncPush({ root, host, fs, settings, transport: hubTransport }).errors,
            [],
          );
        }
        for (const host of hosts) {
          const fs = fsByHost.get(host);
          if (fs === undefined) continue;
          assert.deepEqual(
            syncPull({ root, host, fs, settings, transport: hubTransport }).errors,
            [],
          );
        }
        // Every host must converge to the exact same record set per shard.
        const view = (host: string) => {
          const backend = backendByHost.get(host);
          assert.ok(backend !== undefined);
          return hosts.map((owner) => [
            owner,
            backend.read({ host: owner, repo }).entries.map((e) => e.record),
          ]);
        };
        const expected = view(hosts[0]);
        for (const host of hosts.slice(1)) assert.deepEqual(view(host), expected);
      },
    ),
    { numRuns: 500 },
  );
});

void test("git sync transfers immutable shards and verified snapshots through a local bare remote", () => {
  const base = mkdtempSync(join(tmpdir(), "ao-shard-sync-"));
  const fs = nodeShardFs;
  const git = (args: readonly string[], cwd: string) => {
    const out = spawnSync("git", [...args], {
      cwd,
      encoding: "utf8",
      shell: false,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "AO Test",
        GIT_AUTHOR_EMAIL: "ao-test@example.invalid",
        GIT_COMMITTER_NAME: "AO Test",
        GIT_COMMITTER_EMAIL: "ao-test@example.invalid",
      },
    });
    return { status: out.status ?? 1, stdout: out.stdout, stderr: out.stderr };
  };

  try {
    const bare = join(base, "remote.git");
    const h1Root = join(base, "h1-root");
    const h2Root = join(base, "h2-root");
    const h1Work = join(base, "h1-work");
    const h2Work = join(base, "h2-work");
    for (const dir of [bare, h1Root, h2Root]) {
      const mk = spawnSync("mkdir", ["-p", "-m", "700", dir], { shell: false });
      assert.equal(mk.status, 0);
    }
    assert.equal(git(["init", "--bare", "-b", "main"], bare).status, 0);

    const repo = repoSlug("org/service");
    const h1Shard: ShardId = { host: "h1", repo };
    const h2Shard: ShardId = { host: "h2", repo };
    const b1 = new LocalShardBackend({ root: h1Root, host: "h1", fs, settings, now: () => jan });
    const b2 = new LocalShardBackend({ root: h2Root, host: "h2", fs, settings, now: () => feb });
    b1.append(h1Shard, [{ event: "scope", n: 1 }]);
    b2.append(h2Shard, [{ event: "land", n: 2 }]);
    sealShard({ root: h1Root, host: "h1", fs, settings, shard: h1Shard, before: "2026-02" });

    const t1 = createGitTransport({ fs, workDir: h1Work, remote: bare, branch: "main", git });
    const t2 = createGitTransport({ fs, workDir: h2Work, remote: bare, branch: "main", git });

    const first = syncBidirectional({ root: h1Root, host: "h1", fs, settings, transport: t1 });
    assert.deepEqual(first.pushed.errors, []);
    assert.deepEqual(first.pushed.logsUpdated, ["h1/org+service"]);
    assert.deepEqual(first.pushed.snapshotsUpdated, ["h1/org+service/2026-01"]);

    const second = syncBidirectional({ root: h2Root, host: "h2", fs, settings, transport: t2 });
    assert.deepEqual(second.pulled.errors, []);
    assert.deepEqual(second.pulled.logsUpdated, ["h1/org+service"]);
    assert.deepEqual(second.pulled.snapshotsUpdated, ["h1/org+service/2026-01"]);
    assert.deepEqual(second.pushed.errors, []);
    assert.deepEqual(second.pushed.logsUpdated, ["h2/org+service"]);

    assert.equal(verifySnapshot(fs, snapshotPath(h2Root, h1Shard, "2026-01")).ok, true);
    assert.equal(b2.read(h1Shard).entries.length, 1);

    const third = syncPull({ root: h1Root, host: "h1", fs, settings, transport: t1 });
    assert.deepEqual(third.errors, []);
    assert.deepEqual(third.logsUpdated, ["h2/org+service"]);
    assert.equal(b1.read(h2Shard).entries.length, 1);

    // Ensure no lock files were committed to the bare git remote.
    const lsTree = git(["ls-tree", "-r", "--name-only", "main"], bare);
    assert.equal(lsTree.status, 0);
    assert.equal(lsTree.stdout.includes(LOCK_FILE), false);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
