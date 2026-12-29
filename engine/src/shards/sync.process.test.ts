import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import fc from "fast-check";

import { waitForClose } from "../../tooling/test-child.ts";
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
  // Local shard lock exists solely for local pull serialization; peer lock is never copied.
  assert.equal(localFs.lstat(`${shardDir(root, h2Shard)}/${LOCK_FILE}`)?.size, 0);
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

void test("dir sync rejects cross-shard snapshot whose payload shard differs from path", () => {
  const localFs = new MemoryFs();
  const peerFs = new MemoryFs();
  const root = "/root";
  const h2Shard: ShardId = { host: "h2", repo: "r" };
  const h3Shard: ShardId = { host: "h3", repo: "r" };

  makeBackend(peerFs, root, "h3", jan).append(h3Shard, [{ event: "scope" }]);
  sealShard({ root, host: "h3", fs: peerFs, settings, shard: h3Shard, before: "2026-02" });
  makeBackend(peerFs, root, "h2", jan).append(h2Shard, [{ event: "other" }]);
  const h3Snap = peerFs.nodes.get(snapshotPath(root, h3Shard, "2026-01"));
  assert.ok(h3Snap !== undefined);
  const h2SnapDir = `${shardDir(root, h2Shard)}/${SNAPSHOT_DIR}`;
  peerFs.mkdir(h2SnapDir);
  peerFs.add(snapshotPath(root, h2Shard, "2026-01"), "file", 0o600, { data: h3Snap.data });

  const res = syncPull({
    root,
    host: "h1",
    fs: localFs,
    settings,
    transport: createDirTransport(peerFs, root, true),
  });
  assert.equal(res.errors.length, 1);
  assert.equal(res.errors[0]?.reason.includes("does not match"), true);
  assert.equal(readSnapshot(localFs, snapshotPath(root, h2Shard, "2026-01")), undefined);
});

void test("git sync strips GIT_* decoy, surfaces bad remote fetch, and retries stranded push", () => {
  const base = mkdtempSync(join(tmpdir(), "ao-shard-git-sec-"));
  const fs = nodeShardFs;
  const envKeys = [
    "GIT_DIR",
    "GIT_CONFIG_PARAMETERS",
    "GIT_AUTHOR_NAME",
    "GIT_AUTHOR_EMAIL",
    "GIT_COMMITTER_NAME",
    "GIT_COMMITTER_EMAIL",
  ] as const;
  const savedEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
  const restoreEnv = () => {
    for (const k of envKeys) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
  };
  try {
    const decoy = join(base, "decoy.git");
    const bare = join(base, "remote.git");
    const retryBare = join(base, "retry-remote.git");
    const h1Root = join(base, "h1-root");
    const h1Work = join(base, "h1-work");
    for (const dir of [decoy, bare, retryBare, h1Root]) {
      assert.equal(spawnSync("mkdir", ["-p", "-m", "700", dir], { shell: false }).status, 0);
    }
    for (const repo of [decoy, bare, retryBare]) {
      assert.equal(spawnSync("git", ["init", "--bare", "-b", "main"], { cwd: repo }).status, 0);
    }

    // Nonexistent remote must fail fetch loudly.
    const badTransport = createGitTransport({
      fs,
      workDir: join(base, "bad-work"),
      remote: join(base, "does-not-exist.git"),
      branch: "main",
    });
    const badPull = syncPull({ root: h1Root, host: "h1", fs, settings, transport: badTransport });
    assert.equal(badPull.errors.length, 1);
    assert.equal(badPull.errors[0]?.reason.includes("git fetch failed"), true);

    // GIT_DIR / GIT_CONFIG_PARAMETERS pointing at decoy must be stripped by defaultGit so push lands on real remote.
    process.env.GIT_DIR = decoy;
    process.env.GIT_CONFIG_PARAMETERS = `'url.${decoy}.insteadOf=${bare}'`;
    process.env.GIT_AUTHOR_NAME = "AO Test";
    process.env.GIT_AUTHOR_EMAIL = "ao-test@example.invalid";
    process.env.GIT_COMMITTER_NAME = "AO Test";
    process.env.GIT_COMMITTER_EMAIL = "ao-test@example.invalid";
    const h1Shard: ShardId = { host: "h1", repo: "app" };
    new LocalShardBackend({ root: h1Root, host: "h1", fs, settings, now: () => jan }).append(
      h1Shard,
      [{ event: "scope" }],
    );
    const tDefault = createGitTransport({ fs, workDir: h1Work, remote: bare, branch: "main" });
    const first = syncPush({ root: h1Root, host: "h1", fs, settings, transport: tDefault });
    restoreEnv();
    assert.deepEqual(first.errors, []);
    assert.deepEqual(first.logsUpdated, ["h1/app"]);
    const decoyTree = spawnSync("git", ["branch", "--list"], { cwd: decoy, encoding: "utf8" });
    assert.equal(decoyTree.stdout.trim(), "");
    const realTree = spawnSync("git", ["ls-tree", "-r", "--name-only", "main"], {
      cwd: bare,
      encoding: "utf8",
    });
    assert.equal(realTree.status, 0);
    assert.ok(realTree.stdout.includes("shards/h1/app/events.jsonl"));

    // Stranded commit retry test uses its own isolated bare remote.
    const gitId = (args: readonly string[], cwd: string) => {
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
    const retryWork = join(base, "retry-work");
    let allowPush = false;
    const flakyGit = (args: readonly string[], cwd: string) => {
      if (args[0] === "push" && !allowPush) {
        return { status: 1, stdout: "", stderr: "transient failure" };
      }
      return gitId(args, cwd);
    };
    const tRetry = createGitTransport({
      fs,
      workDir: retryWork,
      remote: retryBare,
      branch: "main",
      git: flakyGit,
    });
    const failed = syncPush({ root: h1Root, host: "h1", fs, settings, transport: tRetry });
    assert.equal(failed.errors.length, 1);
    const beforeRetry = spawnSync("git", ["branch", "--list"], {
      cwd: retryBare,
      encoding: "utf8",
    });
    assert.equal(beforeRetry.stdout.trim(), "");

    allowPush = true;
    const recovered = syncPush({ root: h1Root, host: "h1", fs, settings, transport: tRetry });
    assert.deepEqual(recovered.errors, []);
    assert.deepEqual(recovered.logsUpdated, []);
    const retryTree = spawnSync("git", ["ls-tree", "-r", "--name-only", "main"], {
      cwd: retryBare,
      encoding: "utf8",
    });
    assert.equal(retryTree.status, 0);
    assert.ok(retryTree.stdout.includes("shards/h1/app/events.jsonl"));
  } finally {
    restoreEnv();
    rmSync(base, { recursive: true, force: true });
  }
});

void test("two hosts pushing concurrently after initial pull both converge via rebase", () => {
  const base = mkdtempSync(join(tmpdir(), "ao-shard-git-race-"));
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
    for (const dir of [bare, h1Root, h2Root]) {
      assert.equal(spawnSync("mkdir", ["-p", "-m", "700", dir], { shell: false }).status, 0);
    }
    assert.equal(git(["init", "--bare", "-b", "main"], bare).status, 0);
    const repo = "org+race";
    const s1: ShardId = { host: "h1", repo };
    const s2: ShardId = { host: "h2", repo };
    new LocalShardBackend({ root: h1Root, host: "h1", fs, settings, now: () => jan }).append(s1, [
      { event: "one" },
    ]);
    new LocalShardBackend({ root: h2Root, host: "h2", fs, settings, now: () => feb }).append(s2, [
      { event: "two" },
    ]);
    const t1 = createGitTransport({
      fs,
      workDir: join(base, "w1"),
      remote: bare,
      branch: "main",
      git,
    });
    const t2 = createGitTransport({
      fs,
      workDir: join(base, "w2"),
      remote: bare,
      branch: "main",
      git,
    });
    // Both pull before either pushes (unrelated initial histories).
    assert.deepEqual(
      syncPull({ root: h1Root, host: "h1", fs, settings, transport: t1 }).errors,
      [],
    );
    assert.deepEqual(
      syncPull({ root: h2Root, host: "h2", fs, settings, transport: t2 }).errors,
      [],
    );
    // Both push; second host rebases onto first host's commit automatically.
    assert.deepEqual(
      syncPush({ root: h1Root, host: "h1", fs, settings, transport: t1 }).errors,
      [],
    );
    assert.deepEqual(
      syncPush({ root: h2Root, host: "h2", fs, settings, transport: t2 }).errors,
      [],
    );
    // Both pull again and observe both shards.
    assert.deepEqual(
      syncPull({ root: h1Root, host: "h1", fs, settings, transport: t1 }).errors,
      [],
    );
    assert.deepEqual(
      syncPull({ root: h2Root, host: "h2", fs, settings, transport: t2 }).errors,
      [],
    );
    assert.equal(
      new LocalShardBackend({ root: h1Root, host: "h1", fs, settings, now: () => feb }).read(s2)
        .entries.length,
      1,
    );
    assert.equal(
      new LocalShardBackend({ root: h2Root, host: "h2", fs, settings, now: () => feb }).read(s1)
        .entries.length,
      1,
    );
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

void test("4 concurrent syncPull processes produce zero duplicate records", async () => {
  const base = mkdtempSync(join(tmpdir(), "ao-shard-pull-4p-"));
  const fs = nodeShardFs;
  try {
    const peerRoot = join(base, "peer");
    const dstRoot = join(base, "dst");
    for (const dir of [peerRoot, dstRoot]) {
      assert.equal(spawnSync("mkdir", ["-p", "-m", "700", dir], { shell: false }).status, 0);
    }
    const shard: ShardId = { host: "h2", repo: "r" };
    const b = new LocalShardBackend({ root: peerRoot, host: "h2", fs, settings, now: () => jan });
    b.append(shard, [{ event: "a" }, { event: "b" }, { event: "c" }]);
    const script = `
      import { createDirTransport, nodeShardFs, SHARD_DEFAULTS, syncPull } from "./src/shards/entry.ts";
      const settings = { ...SHARD_DEFAULTS, layout: "sharded", durable: true };
      const res = syncPull({
        root: ${JSON.stringify(dstRoot)},
        host: "h1",
        fs: nodeShardFs,
        settings,
        transport: createDirTransport(nodeShardFs, ${JSON.stringify(peerRoot)}, true),
      });
      if (res.errors.length > 0) { console.error(JSON.stringify(res.errors)); process.exit(1); }
    `;
    const runOne = () =>
      new Promise<{ status: number; stderr: string }>((resolve) => {
        const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
          cwd: join(import.meta.dirname, "../.."),
          shell: false,
        });
        let stderr = "";
        child.stderr.on("data", (chunk: Buffer) => {
          stderr += chunk.toString("utf8");
        });
        child.on("close", (code) => resolve({ status: code ?? 1, stderr }));
      });
    const procs = await Promise.all(Array.from({ length: 4 }, () => runOne()));
    for (const p of procs) assert.equal(p.status, 0, p.stderr);
    const read = new LocalShardBackend({
      root: dstRoot,
      host: "h1",
      fs,
      settings,
      now: () => jan,
    }).read(shard);
    assert.equal(read.entries.length, 3);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

const holdLockScript = `
const { DatabaseSync } = require("node:sqlite");
const db = new DatabaseSync(process.argv[1]);
db.exec("BEGIN EXCLUSIVE");
process.stdout.write("locked\\n");
setTimeout(() => { db.exec("ROLLBACK"); db.close(); }, Number(process.argv[2]));
`;

async function holdLock(lockPath: string, ms: number) {
  const child = spawn(process.execPath, ["-e", holdLockScript, lockPath, String(ms)], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  await new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.stdout.once("data", () => resolve());
  });
  return child;
}

void test("syncPull and syncPush deterministically wait on shard locks and git workDir lock", async () => {
  const base = mkdtempSync(join(tmpdir(), "ao-shard-lock-det-"));
  const fs = nodeShardFs;
  try {
    const peerRoot = join(base, "peer");
    const localRoot = join(base, "local");
    for (const dir of [peerRoot, localRoot]) {
      assert.equal(spawnSync("mkdir", ["-p", "-m", "700", dir], { shell: false }).status, 0);
    }
    const ownShard: ShardId = { host: "h1", repo: "own" };
    const peerShard: ShardId = { host: "h2", repo: "peer" };
    new LocalShardBackend({ root: localRoot, host: "h1", fs, settings, now: () => jan }).append(
      ownShard,
      [{ event: "mine" }],
    );
    new LocalShardBackend({ root: peerRoot, host: "h2", fs, settings, now: () => jan }).append(
      peerShard,
      [{ event: "theirs" }],
    );

    const shortSettings = { ...settings, lockTimeoutMs: 200 };
    const peerTransport = createDirTransport(fs, peerRoot, true);

    // Ensure peer lock file exists in localRoot, then hold it in another process.
    assert.deepEqual(
      syncPull({ root: localRoot, host: "h1", fs, settings, transport: peerTransport }).errors,
      [],
    );
    const peerLock = `${shardDir(localRoot, peerShard)}/${LOCK_FILE}`;
    const peerHeld = await holdLock(peerLock, 1200);
    try {
      const pullBlocked = syncPull({
        root: localRoot,
        host: "h1",
        fs,
        settings: shortSettings,
        transport: peerTransport,
      });
      assert.equal(pullBlocked.errors.length, 1);
      assert.equal(pullBlocked.errors[0]?.reason.includes("lock_timeout_ms"), true);
    } finally {
      if (peerHeld.exitCode === null && peerHeld.signalCode === null) peerHeld.kill();
      await waitForClose(peerHeld);
    }

    // Hold own shard lock in another process and verify syncPush blocks on it.
    const ownLock = `${shardDir(localRoot, ownShard)}/${LOCK_FILE}`;
    const ownHeld = await holdLock(ownLock, 1200);
    try {
      const pushBlocked = syncPush({
        root: localRoot,
        host: "h1",
        fs,
        settings: shortSettings,
        transport: peerTransport,
      });
      assert.equal(pushBlocked.errors.length, 1);
      assert.equal(pushBlocked.errors[0]?.reason.includes("lock_timeout_ms"), true);
    } finally {
      if (ownHeld.exitCode === null && ownHeld.signalCode === null) ownHeld.kill();
      await waitForClose(ownHeld);
    }

    // Once released, syncPush succeeds.
    const pushOk = syncPush({
      root: localRoot,
      host: "h1",
      fs,
      settings: shortSettings,
      transport: peerTransport,
    });
    assert.deepEqual(pushOk.errors, []);

    // Git transport must hold workDir lock around ensureRepo, commit, and push.
    const bare = join(base, "remote.git");
    const workDir = join(base, "work");
    assert.equal(spawnSync("mkdir", ["-p", "-m", "700", bare], { shell: false }).status, 0);
    assert.equal(spawnSync("git", ["init", "--bare", "-b", "main"], { cwd: bare }).status, 0);
    let inWorkLock = 0;
    const lockedOps: string[] = [];
    const spyingFs = {
      ...fs,
      lock: <T>(
        path: string,
        expected: Parameters<typeof fs.lock>[1],
        s: Parameters<typeof fs.lock>[2],
        critical: () => T,
      ): T => {
        const isWork = path === `${workDir}/${LOCK_FILE}`;
        if (isWork) inWorkLock++;
        try {
          return fs.lock(path, expected, s, critical);
        } finally {
          if (isWork) inWorkLock--;
        }
      },
    };
    const spyingGit = (args: readonly string[], cwd: string) => {
      if (inWorkLock > 0) lockedOps.push(args[0] ?? "");
      else assert.fail(`git ${args[0] ?? ""} ran without holding workDir lock`);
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
    const gitTransport = createGitTransport({
      fs: spyingFs,
      workDir,
      remote: bare,
      branch: "main",
      git: spyingGit,
    });
    assert.deepEqual(
      syncPush({ root: localRoot, host: "h1", fs, settings, transport: gitTransport }).errors,
      [],
    );
    assert.ok(lockedOps.includes("init"));
    assert.ok(lockedOps.includes("fetch"));
    assert.ok(lockedOps.includes("commit"));
    assert.ok(lockedOps.includes("push"));

    lockedOps.length = 0;
    assert.deepEqual(
      syncPull({ root: localRoot, host: "h1", fs, settings, transport: gitTransport }).errors,
      [],
    );
    assert.ok(lockedOps.includes("fetch"));
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

void test("new workDir fetches before writing, skips write on fetch error, and tightens on rebase abort", () => {
  const base = mkdtempSync(join(tmpdir(), "ao-shard-new-wd-"));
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
    const h1WorkA = join(base, "h1-work-a");
    const h1WorkB = join(base, "h1-work-b");
    const badWork = join(base, "bad-work");
    for (const dir of [bare, h1Root]) {
      assert.equal(spawnSync("mkdir", ["-p", "-m", "700", dir], { shell: false }).status, 0);
    }
    assert.equal(git(["init", "--bare", "-b", "main"], bare).status, 0);

    const shard: ShardId = { host: "h1", repo: "app" };
    const backend = new LocalShardBackend({
      root: h1Root,
      host: "h1",
      fs,
      settings,
      now: () => jan,
    });
    backend.append(shard, [{ event: "first" }]);
    const tA = createGitTransport({ fs, workDir: h1WorkA, remote: bare, branch: "main", git });
    assert.deepEqual(
      syncPush({ root: h1Root, host: "h1", fs, settings, transport: tA }).errors,
      [],
    );

    // Append a second record locally and push from a brand-new workDir WITHOUT calling syncPull first.
    backend.append(shard, [{ event: "second" }]);
    const tB = createGitTransport({ fs, workDir: h1WorkB, remote: bare, branch: "main", git });
    const pushB = syncPush({ root: h1Root, host: "h1", fs, settings, transport: tB });
    assert.deepEqual(pushB.errors, []);
    assert.deepEqual(pushB.logsUpdated, ["h1/app"]);

    // Verify fetch failure on new workDir writes nothing under workDir/shards.
    const tBad = createGitTransport({
      fs,
      workDir: badWork,
      remote: join(base, "missing.git"),
      branch: "main",
      git,
    });
    const badPush = syncPush({ root: h1Root, host: "h1", fs, settings, transport: tBad });
    assert.equal(badPush.errors.length, 1);
    assert.equal(fs.lstat(join(badWork, "shards")), undefined);

    // Force a rebase abort and verify events.jsonl mode is tightened back to 0600.
    const eventsPath = join(h1WorkB, "shards/h1/app/events.jsonl");
    const abortingGit = (args: readonly string[], cwd: string) => {
      if (args[0] === "merge") return { status: 1, stdout: "", stderr: "cannot ff" };
      if (args[0] === "rebase" && args[1] !== "--abort") {
        chmodSync(eventsPath, 0o644);
        return { status: 1, stdout: "", stderr: "conflict" };
      }
      return git(args, cwd);
    };
    const tAbort = createGitTransport({
      fs,
      workDir: h1WorkB,
      remote: bare,
      branch: "main",
      git: abortingGit,
    });
    const aborted = syncPull({ root: h1Root, host: "h1", fs, settings, transport: tAbort });
    assert.equal(aborted.errors.length, 1);
    assert.equal(aborted.errors[0]?.reason.includes("git rebase failed"), true);
    assert.equal(lstatSync(eventsPath).mode & 0o077, 0);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

void test("syncPush recovers from A->B->A divergence via reset --hard after rebase abort", () => {
  const base = mkdtempSync(join(tmpdir(), "ao-shard-aba-"));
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
    const rootA = join(base, "root-a");
    const rootB = join(base, "root-b");
    const workA = join(base, "work-a");
    const workB = join(base, "work-b");
    for (const dir of [bare, rootA, rootB]) {
      assert.equal(spawnSync("mkdir", ["-p", "-m", "700", dir], { shell: false }).status, 0);
    }
    assert.equal(git(["init", "--bare", "-b", "main"], bare).status, 0);

    const shard: ShardId = { host: "h1", repo: "app" };
    const bA = new LocalShardBackend({ root: rootA, host: "h1", fs, settings, now: () => jan });
    const bB = new LocalShardBackend({ root: rootB, host: "h1", fs, settings, now: () => feb });
    const tA = createGitTransport({ fs, workDir: workA, remote: bare, branch: "main", git });
    const tB = createGitTransport({ fs, workDir: workB, remote: bare, branch: "main", git });

    // A pushes event 1.
    bA.append(shard, [{ event: "e1" }]);
    assert.deepEqual(syncPush({ root: rootA, host: "h1", fs, settings, transport: tA }).errors, []);

    // B clones state (e1) and pushes event 2.
    assert.deepEqual(syncPull({ root: rootB, host: "h1", fs, settings, transport: tB }).errors, []);
    const bShardDir = shardDir(rootB, shard);
    for (const d of [join(rootB, "shards"), join(rootB, "shards/h1"), bShardDir]) {
      assert.equal(spawnSync("mkdir", ["-m", "700", d], { shell: false }).status, 0);
    }
    const bEvents = join(workB, "shards/h1/app/events.jsonl");
    writeFileSync(
      join(bShardDir, LOG_FILE),
      readFileSync(join(workA, "shards/h1/app/events.jsonl")),
      {
        mode: 0o600,
      },
    );
    bB.append(shard, [{ event: "e2" }]);
    assert.deepEqual(syncPush({ root: rootB, host: "h1", fs, settings, transport: tB }).errors, []);
    assert.ok(readFileSync(bEvents, "utf8").includes("e2"));

    // A appends event 3 locally (so rootA diverges from origin) and pushes with a simulated
    // stranded conflicting commit in workA: first attempt fails rebase and resets workA to origin.
    bA.append(shard, [{ event: "e3" }]);
    let failPushOnce = true;
    const flakeA = (args: readonly string[], cwd: string) => {
      if (args[0] === "push" && failPushOnce) {
        failPushOnce = false;
        return { status: 1, stdout: "", stderr: "non-fast-forward" };
      }
      return git(args, cwd);
    };
    const tAFlake = createGitTransport({
      fs,
      workDir: workA,
      remote: bare,
      branch: "main",
      git: flakeA,
    });
    // Force workA to hold an unpushed commit [e1, e3] before origin [e1, e2] is pulled.
    const tAStale = createGitTransport({
      fs,
      workDir: workA,
      remote: bare,
      branch: "main",
      git: (args, cwd) => {
        if (args[0] === "fetch") {
          return { status: 1, stdout: "", stderr: "couldn't find remote ref" };
        }
        return flakeA(args, cwd);
      },
    });
    const stranded = syncPush({ root: rootA, host: "h1", fs, settings, transport: tAStale });
    assert.equal(stranded.errors.length, 1);

    // Next syncPush pulls origin [e1, e2], hits rebase conflict, aborts, and resets workA to origin/main.
    const resetRes = syncPush({ root: rootA, host: "h1", fs, settings, transport: tAFlake });
    assert.equal(resetRes.errors.length, 1);
    assert.equal(resetRes.errors[0]?.reason.includes("git rebase failed"), true);
    const workAHead = git(["rev-parse", "HEAD"], workA).stdout.trim();
    const originHead = git(["rev-parse", "origin/main"], workA).stdout.trim();
    assert.equal(workAHead, originHead);

    // Once rootA matches origin's prefix [e1, e2], adding e4 and pushing succeeds cleanly (not deadlocked).
    const convergedBytes = readFileSync(join(workA, "shards/h1/app/events.jsonl"));
    writeFileSync(join(rootA, "shards/h1/app/events.jsonl"), convergedBytes);
    bA.append(shard, [{ event: "e4" }]);
    const recovered = syncPush({ root: rootA, host: "h1", fs, settings, transport: tA });
    assert.deepEqual(recovered.errors, []);
    assert.deepEqual(recovered.logsUpdated, ["h1/app"]);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

void test("syncPush does not hold own shard lock during fetch and fetches once for many shards", () => {
  const base = mkdtempSync(join(tmpdir(), "ao-shard-fetch-lock-"));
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
    const root = join(base, "root");
    const work = join(base, "work");
    for (const dir of [bare, root]) {
      assert.equal(spawnSync("mkdir", ["-p", "-m", "700", dir], { shell: false }).status, 0);
    }
    assert.equal(git(["init", "--bare", "-b", "main"], bare).status, 0);

    const backend = new LocalShardBackend({ root, host: "h1", fs, settings, now: () => jan });
    for (let i = 0; i < 5; i++) {
      backend.append({ host: "h1", repo: `r${String(i)}` }, [{ event: "ev", i }]);
    }

    let fetchCount = 0;
    let appendDuringFetchOk = false;
    const checkingGit = (args: readonly string[], cwd: string) => {
      if (args[0] === "fetch") {
        fetchCount++;
        // During fetch, the own shard lock MUST NOT be held, so a concurrent append succeeds immediately.
        const fastSettings = { ...settings, lockTimeoutMs: 100 };
        new LocalShardBackend({
          root,
          host: "h1",
          fs,
          settings: fastSettings,
          now: () => feb,
        }).append({ host: "h1", repo: "r0" }, [{ event: "during-fetch" }]);
        appendDuringFetchOk = true;
      }
      return git(args, cwd);
    };
    const transport = createGitTransport({
      fs,
      workDir: work,
      remote: bare,
      branch: "main",
      git: checkingGit,
    });
    const res = syncPush({ root, host: "h1", fs, settings, transport });
    assert.deepEqual(res.errors, []);
    assert.equal(res.logsUpdated.length, 5);
    assert.equal(appendDuringFetchOk, true);
    assert.equal(fetchCount, 1);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

void test("defaultGit forces LC_ALL=C", () => {
  const base = mkdtempSync(join(tmpdir(), "ao-shard-lc-all-"));
  const fs = nodeShardFs;
  const savedPath = process.env.PATH;
  const savedLc = process.env.LC_ALL;
  try {
    const binDir = join(base, "bin");
    const root = join(base, "root");
    const work = join(base, "work");
    const bare = join(base, "remote.git");
    const seenFile = join(base, "lc_all.txt");
    for (const dir of [binDir, root, bare]) {
      assert.equal(spawnSync("mkdir", ["-p", "-m", "700", dir], { shell: false }).status, 0);
    }
    assert.equal(spawnSync("git", ["init", "--bare", "-b", "main"], { cwd: bare }).status, 0);
    const realGit = spawnSync("which", ["git"], { encoding: "utf8" }).stdout.trim();
    const fakeGit = join(binDir, "git");
    writeFileSync(
      fakeGit,
      `#!/bin/sh\nprintf '%s' "$LC_ALL" > ${JSON.stringify(seenFile)}\nexec ${JSON.stringify(realGit)} "$@"\n`,
    );
    chmodSync(fakeGit, 0o755);

    process.env.PATH = `${binDir}:${savedPath ?? ""}`;
    process.env.LC_ALL = "en_US.UTF-8";
    const t = createGitTransport({ fs, workDir: work, remote: bare, branch: "main" });
    assert.deepEqual(syncPull({ root, host: "h1", fs, settings, transport: t }).errors, []);
    assert.equal(readFileSync(seenFile, "utf8"), "C");
  } finally {
    if (savedPath === undefined) delete process.env.PATH;
    else process.env.PATH = savedPath;
    if (savedLc === undefined) delete process.env.LC_ALL;
    else process.env.LC_ALL = savedLc;
    rmSync(base, { recursive: true, force: true });
  }
});
