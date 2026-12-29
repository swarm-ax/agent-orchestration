// Immutable peer shard and verified monthly snapshot sync over ShardFs / safe-fs.ts.
// Each host owns and pushes only `<root>/shards/<host>/<repo>/` and pulls peers (`!== host`).
// Lock files are local only and never synced.
import { spawnSync } from "node:child_process";
import { chmodSync, lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { LocalShardBackend } from "./backend.ts";
import { LOG_FILE, shardDir, shardKey, type ShardId } from "./layout.ts";
import { origin, readLog } from "./log.ts";
import { checkDir, privateDir, verifiedDir, withPrivate, type ShardFs } from "./safe-fs.ts";
import { SHARD_DEFAULTS, type ShardSettings } from "./settings.ts";
import { SNAPSHOT_DIR, snapshotMonthFromPath, snapshotPath, verifySnapshot } from "./snapshot.ts";

export type SyncShardError = { readonly shard: string; readonly reason: string };
export type SyncResult = {
  readonly logsUpdated: string[];
  readonly snapshotsUpdated: string[];
  readonly skipped: string[];
  readonly errors: SyncShardError[];
};
export interface SyncTransport {
  listShards(): ShardId[];
  readLog(shard: ShardId): Uint8Array | undefined;
  writeLog(shard: ShardId, bytes: Uint8Array, existingSize: number): void;
  listSnapshots(shard: ShardId): string[];
  readSnapshot(shard: ShardId, month: string): Uint8Array | undefined;
  writeSnapshot(shard: ShardId, month: string, bytes: Uint8Array): void;
  digest(bytes: Uint8Array): string;
  pull?(): void;
  push?(): void;
}
export type SyncOptions = {
  readonly root: string;
  readonly host: string;
  readonly fs: ShardFs;
  readonly settings: ShardSettings;
  readonly transport: SyncTransport;
  readonly observe?: (hlc: string) => void;
};
export type GitCommandResult = {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
};
export type GitRunner = (args: readonly string[], cwd: string) => GitCommandResult;
export type GitTransportOptions = {
  readonly fs: ShardFs;
  readonly workDir: string;
  readonly remote: string;
  readonly branch?: string;
  readonly durable?: boolean;
  readonly git?: GitRunner;
};

const ZERO = new Uint8Array();
const readAll = (fs: ShardFs, path: string): Uint8Array | undefined =>
  withPrivate(
    fs,
    path,
    "read",
    (h, info) => fs.read(h, 0, info.size),
    () => undefined,
  );

function bytesPrefix(full: Uint8Array, prefix: Uint8Array): boolean {
  if (full.length < prefix.length) return false;
  for (let i = 0; i < prefix.length; i++) if (full[i] !== prefix[i]) return false;
  return true;
}

function listSnapMonths(fs: ShardFs, root: string, shard: ShardId): string[] {
  const dir = shardDir(root, shard);
  const snapDir = `${dir}/${SNAPSHOT_DIR}`;
  if (!privateDir(fs, root, dir, false, false) || fs.lstat(snapDir) === undefined) return [];
  checkDir(fs, snapDir);
  return (fs.files?.(snapDir) ?? [])
    .map((name) => snapshotMonthFromPath(name))
    .filter((m): m is string => m !== undefined)
    .sort();
}

function readVerifiedSnap(
  fs: ShardFs,
  root: string,
  shard: ShardId,
  month: string,
): Uint8Array | undefined {
  const path = snapshotPath(root, shard, month);
  if (fs.lstat(path) === undefined) return undefined;
  const checked = verifySnapshot(fs, path);
  if (!checked.ok)
    throw new Error(`Snapshot check failed: ${checked.reason}; action: inspect ${path}`);
  return readAll(fs, path);
}

function appendTail(
  fs: ShardFs,
  root: string,
  shard: ShardId,
  tail: Uint8Array,
  existingSize: number,
  durable: boolean,
): void {
  const dir = shardDir(root, shard);
  privateDir(fs, root, dir, durable);
  withPrivate(fs, `${dir}/${LOG_FILE}`, "append", (h, info) => {
    if (info.size !== existingSize)
      throw new Error(`Shard ${shardKey(shard)} size changed during sync; action: retry sync`);
    fs.write(h, tail);
    if (durable) fs.sync(h);
    if (durable && existingSize === 0) fs.syncDir(dir);
  });
}

function writeSnap(
  fs: ShardFs,
  root: string,
  shard: ShardId,
  month: string,
  bytes: Uint8Array,
  durable: boolean,
): void {
  const snapDir = `${shardDir(root, shard)}/${SNAPSHOT_DIR}`;
  privateDir(fs, root, snapDir, durable);
  const target = snapshotPath(root, shard, month);
  withPrivate(fs, target, "append", (h, info) => {
    if (info.size > 0)
      throw new Error(
        `Snapshot ${target} already exists; action: verify it instead of overwriting`,
      );
    fs.write(h, bytes);
    if (durable) fs.sync(h);
    if (durable) fs.syncDir(snapDir);
  });
}

function formatErr(shard: string, error: unknown): SyncShardError {
  const msg = error instanceof Error ? error.message : String(error);
  return { shard, reason: msg.includes("action:") ? msg : `${msg}; action: inspect ${shard}` };
}

/** Create a directory-backed sync transport over any ShardFs root. */
export function createDirTransport(fs: ShardFs, peerRoot: string, durable = false): SyncTransport {
  const listShards = (): ShardId[] =>
    new LocalShardBackend({
      root: peerRoot,
      host: "sync_peer",
      fs,
      settings: { ...SHARD_DEFAULTS, layout: "sharded", durable },
      now: () => 0,
    }).discover();
  return {
    listShards,
    readLog: (s) => {
      const dir = shardDir(peerRoot, s);
      return verifiedDir(fs, peerRoot, dir) ? readAll(fs, `${dir}/${LOG_FILE}`) : undefined;
    },
    writeLog: (s, bytes, size) => appendTail(fs, peerRoot, s, bytes, size, durable),
    listSnapshots: (s) => listSnapMonths(fs, peerRoot, s),
    readSnapshot: (s, m) => readVerifiedSnap(fs, peerRoot, s, m),
    writeSnapshot: (s, m, bytes) => writeSnap(fs, peerRoot, s, m, bytes, durable),
    digest: (b) => fs.digest(b),
  };
}

function defaultGit(args: readonly string[], cwd: string): GitCommandResult {
  const r = spawnSync("git", [...args], { cwd, encoding: "utf8", shell: false });
  return { status: r.status ?? 1, stdout: r.stdout, stderr: r.stderr };
}

function tightenPrivate(dir: string): void {
  const stat = lstatSync(dir, { throwIfNoEntry: false });
  if (stat === undefined || stat.isSymbolicLink() || !stat.isDirectory()) return;
  chmodSync(dir, 0o700);
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const child = join(dir, e.name);
    if (!e.isSymbolicLink() && e.isDirectory()) tightenPrivate(child);
    else if (!e.isSymbolicLink() && e.isFile()) chmodSync(child, 0o600);
  }
}

function runGit(
  git: GitRunner,
  args: readonly string[],
  cwd: string,
  hint: string,
): GitCommandResult {
  const res = git(args, cwd);
  if (res.status !== 0)
    throw new Error(`git ${args[0] ?? ""} failed: ${res.stderr.trim()}; action: ${hint}`);
  return res;
}

function ensureRepo(
  git: GitRunner,
  fs: ShardFs,
  dir: string,
  remote: string,
  branch: string,
): void {
  if (fs.lstat(`${dir}/.git`) !== undefined) return;
  if (fs.lstat(dir) === undefined) fs.mkdir(dir);
  runGit(git, ["init", "-b", branch], dir, "check git installation");
  runGit(git, ["remote", "add", "origin", remote], dir, "check remote path");
}

/** Create a git-backed sync transport over a local bare repo or remote URL using ShardFs. */
export function createGitTransport(options: GitTransportOptions): SyncTransport {
  const { fs, workDir, remote, durable = true } = options;
  const branch = options.branch ?? "main";
  const git = options.git ?? defaultGit;
  const dir = createDirTransport(fs, workDir, durable);
  return {
    ...dir,
    listSnapshots: (shard) => {
      const rel = `shards/${shard.host}/${shard.repo}/${SNAPSHOT_DIR}`;
      const snapDir = `${workDir}/${rel}`;
      if (fs.lstat(snapDir) === undefined) return [];
      checkDir(fs, snapDir);
      const out = git(["ls-files", rel], workDir);
      if (out.status !== 0) return [];
      return out.stdout
        .split("\n")
        .map((line) => snapshotMonthFromPath(line.trim()))
        .filter((m): m is string => m !== undefined)
        .sort();
    },
    pull: () => {
      ensureRepo(git, fs, workDir, remote, branch);
      if (git(["fetch", "origin", branch], workDir).status !== 0) return;
      runGit(git, ["merge", "--ff-only", `origin/${branch}`], workDir, "resolve git divergence");
      tightenPrivate(join(workDir, "shards"));
    },
    push: () => {
      ensureRepo(git, fs, workDir, remote, branch);
      if (
        runGit(
          git,
          ["status", "--porcelain", "--", "shards"],
          workDir,
          "check git",
        ).stdout.trim() === ""
      )
        return;
      runGit(git, ["add", "--", "shards"], workDir, "check git index");
      runGit(git, ["commit", "-m", "sync shards"], workDir, "check git user config");
      runGit(git, ["push", "origin", `HEAD:refs/heads/${branch}`], workDir, "pull and retry push");
    },
  };
}

function syncOneLog(
  src: Uint8Array | undefined,
  dst: Uint8Array | undefined,
  shard: ShardId,
  write: (tail: Uint8Array, existingSize: number) => void,
): boolean {
  if (src === undefined || src.length === 0) return false;
  const current = dst ?? ZERO;
  if (bytesPrefix(current, src)) return false;
  if (!bytesPrefix(src, current))
    throw new Error(`Shard log ${shardKey(shard)} diverged; action: inspect both logs`);
  write(src.subarray(current.length), current.length);
  return true;
}

function syncSnaps(
  shard: ShardId,
  months: readonly string[],
  readSrc: (m: string) => Uint8Array | undefined,
  readDst: (m: string) => Uint8Array | undefined,
  writeDst: (m: string, b: Uint8Array) => void,
  digest: (b: Uint8Array) => string,
): string[] {
  const updated: string[] = [];
  for (const m of months) {
    const src = readSrc(m);
    if (src === undefined) continue;
    const dst = readDst(m);
    if (dst !== undefined) {
      if (digest(dst) !== digest(src))
        throw new Error(`Snapshot mismatch for ${shardKey(shard)} ${m}; action: inspect both`);
      continue;
    }
    writeDst(m, src);
    updated.push(`${shardKey(shard)}/${m}`);
  }
  return updated;
}

/** Pull immutable peer shard logs and verified monthly snapshots into the local root. */
export function syncPull(options: SyncOptions): SyncResult {
  const { root, host, fs, settings, transport } = options;
  const res: SyncResult = { logsUpdated: [], snapshotsUpdated: [], skipped: [], errors: [] };
  transport.pull?.();
  for (const shard of transport.listShards()) {
    const key = shardKey(shard);
    if (shard.host === host) {
      res.skipped.push(key);
      continue;
    }
    try {
      const dir = shardDir(root, shard);
      const local = verifiedDir(fs, root, dir) ? readAll(fs, `${dir}/${LOG_FILE}`) : undefined;
      if (
        syncOneLog(transport.readLog(shard), local, shard, (t, sz) =>
          appendTail(fs, root, shard, t, sz, settings.durable),
        )
      ) {
        res.logsUpdated.push(key);
        if (options.observe !== undefined)
          for (const e of readLog(fs, `${dir}/${LOG_FILE}`, origin(key)).entries)
            options.observe(e.record.hlc);
      }
      res.snapshotsUpdated.push(
        ...syncSnaps(
          shard,
          transport.listSnapshots(shard),
          (m) => transport.readSnapshot(shard, m),
          (m) => readAll(fs, snapshotPath(root, shard, m)),
          (m, b) => writeSnap(fs, root, shard, m, b, settings.durable),
          (b) => fs.digest(b),
        ),
      );
    } catch (error) {
      res.errors.push(formatErr(key, error));
    }
  }
  return res;
}

/** Push local host shard logs and verified monthly snapshots to the sync transport. */
export function syncPush(options: SyncOptions): SyncResult {
  const { root, host, fs, settings, transport } = options;
  const res: SyncResult = { logsUpdated: [], snapshotsUpdated: [], skipped: [], errors: [] };
  const backend = new LocalShardBackend({ root, host, fs, settings, now: () => 0 });
  for (const shard of backend.discover()) {
    const key = shardKey(shard);
    if (shard.host !== host) {
      res.skipped.push(key);
      continue;
    }
    try {
      const local = readAll(fs, `${shardDir(root, shard)}/${LOG_FILE}`);
      if (
        syncOneLog(local, transport.readLog(shard), shard, (t, sz) =>
          transport.writeLog(shard, t, sz),
        )
      )
        res.logsUpdated.push(key);
      res.snapshotsUpdated.push(
        ...syncSnaps(
          shard,
          listSnapMonths(fs, root, shard),
          (m) => readVerifiedSnap(fs, root, shard, m),
          (m) => transport.readSnapshot(shard, m),
          (m, b) => transport.writeSnapshot(shard, m, b),
          (b) => transport.digest(b),
        ),
      );
    } catch (error) {
      res.errors.push(formatErr(key, error));
    }
  }
  transport.push?.();
  return res;
}

/** Pull peer shards and push local host shards in one pass. */
export function syncBidirectional(options: SyncOptions): {
  readonly pulled: SyncResult;
  readonly pushed: SyncResult;
} {
  return { pulled: syncPull(options), pushed: syncPush(options) };
}
