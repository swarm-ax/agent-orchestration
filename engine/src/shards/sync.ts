// Immutable peer shard and verified monthly snapshot sync over ShardFs / safe-fs.ts.
// Each host owns `<root>/shards/<host>/<repo>/` and pulls peers (`!== host`). Lock files stay local.
import { spawnSync } from "node:child_process";
import { chmodSync, lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { LocalShardBackend } from "./backend.ts";
import { LOCK_FILE, LOG_FILE, shardDir, shardKey, type ShardId } from "./layout.ts";
import { origin, readLog } from "./log.ts";
import {
  checkDir,
  checkSidecars,
  privateDir,
  verifiedDir,
  withPrivate,
  type ShardFs,
} from "./safe-fs.ts";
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
const MAX_PUSH_RETRIES = 4;
const GIT_TIMEOUT_MS = 30_000;
const STRIP_GIT_ENV =
  "GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_COMMON_DIR GIT_NAMESPACE GIT_PREFIX GIT_CONFIG GIT_CONFIG_PARAMETERS GIT_CONFIG_COUNT GIT_IMPLICIT_WORK_TREE GIT_GRAFT_FILE GIT_NO_REPLACE_OBJECTS GIT_REPLACE_REF_BASE GIT_SHALLOW_FILE".split(
    " ",
  );
const emptyResult = (): SyncResult => ({
  logsUpdated: [],
  snapshotsUpdated: [],
  skipped: [],
  errors: [],
});
const readAll = (fs: ShardFs, path: string): Uint8Array | undefined =>
  withPrivate(
    fs,
    path,
    "read",
    (h, info) => fs.read(h, 0, info.size),
    () => undefined,
  );
const formatErr = (shard: string, error: unknown): SyncShardError => {
  const msg = error instanceof Error ? error.message : String(error);
  return { shard, reason: msg.includes("action:") ? msg : `${msg}; action: inspect ${shard}` };
};
const bytesPrefix = (full: Uint8Array, prefix: Uint8Array): boolean => {
  if (full.length < prefix.length) return false;
  for (let i = 0; i < prefix.length; i++) if (full[i] !== prefix[i]) return false;
  return true;
};
const listSnapMonths = (fs: ShardFs, root: string, shard: ShardId): string[] => {
  const dir = shardDir(root, shard);
  const snapDir = `${dir}/${SNAPSHOT_DIR}`;
  if (!privateDir(fs, root, dir, false, false) || fs.lstat(snapDir) === undefined) return [];
  checkDir(fs, snapDir);
  return (fs.files?.(snapDir) ?? [])
    .map((n) => snapshotMonthFromPath(n))
    .filter((m): m is string => m !== undefined)
    .sort();
};
const readVerifiedSnap = (
  fs: ShardFs,
  root: string,
  shard: ShardId,
  month: string,
): Uint8Array | undefined => {
  const path = snapshotPath(root, shard, month);
  if (fs.lstat(path) === undefined) return undefined;
  const checked = verifySnapshot(fs, path);
  if (!checked.ok)
    throw new Error(`Snapshot check failed: ${checked.reason}; action: inspect ${path}`);
  const expected = shardKey(shard);
  if (checked.snapshot.shard !== expected)
    throw new Error(
      `Snapshot shard "${checked.snapshot.shard}" does not match "${expected}"; action: inspect ${path}`,
    );
  return readAll(fs, path);
};
const writePrivateBytes = (
  fs: ShardFs,
  root: string,
  dir: string,
  path: string,
  bytes: Uint8Array,
  expectedSize: number,
  durable: boolean,
  why: string,
): void => {
  privateDir(fs, root, dir, durable);
  withPrivate(fs, path, "append", (h, info) => {
    if (info.size !== expectedSize) throw new Error(why);
    fs.write(h, bytes);
    if (durable) fs.sync(h);
    if (durable && expectedSize === 0) fs.syncDir(dir);
  });
};
const withLock = <T>(fs: ShardFs, lock: string, settings: ShardSettings, fn: () => T): T => {
  const expected = withPrivate(fs, lock, "append", (_, info) => info);
  checkSidecars(fs, lock);
  return fs.lock(lock, expected, settings, fn);
};
const withShardLock = <T>(
  fs: ShardFs,
  root: string,
  shard: ShardId,
  settings: ShardSettings,
  fn: () => T,
): T => {
  const dir = shardDir(root, shard);
  privateDir(fs, root, dir, settings.durable);
  return withLock(fs, `${dir}/${LOCK_FILE}`, settings, fn);
};
/** Create a directory-backed sync transport over any ShardFs root. */
export function createDirTransport(fs: ShardFs, peerRoot: string, durable = false): SyncTransport {
  const settings = { ...SHARD_DEFAULTS, layout: "sharded" as const, durable };
  return {
    listShards: () =>
      new LocalShardBackend({
        root: peerRoot,
        host: "sync_peer",
        fs,
        settings,
        now: () => 0,
      }).discover(),
    readLog: (s) => {
      const dir = shardDir(peerRoot, s);
      return verifiedDir(fs, peerRoot, dir) ? readAll(fs, `${dir}/${LOG_FILE}`) : undefined;
    },
    writeLog: (s, b, sz) => {
      const dir = shardDir(peerRoot, s);
      writePrivateBytes(
        fs,
        peerRoot,
        dir,
        `${dir}/${LOG_FILE}`,
        b,
        sz,
        durable,
        `Shard ${shardKey(s)} size changed; action: retry sync`,
      );
    },
    listSnapshots: (s) => listSnapMonths(fs, peerRoot, s),
    readSnapshot: (s, m) => readVerifiedSnap(fs, peerRoot, s, m),
    writeSnapshot: (s, m, b) => {
      const path = snapshotPath(peerRoot, s, m);
      writePrivateBytes(
        fs,
        peerRoot,
        `${shardDir(peerRoot, s)}/${SNAPSHOT_DIR}`,
        path,
        b,
        0,
        durable,
        `Snapshot ${path} exists; action: verify instead`,
      );
    },
    digest: (b) => fs.digest(b),
  };
}
const defaultGit = (args: readonly string[], cwd: string): GitCommandResult => {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" };
  for (const key of STRIP_GIT_ENV) delete env[key];
  const r = spawnSync("git", [...args], {
    cwd,
    encoding: "utf8",
    shell: false,
    timeout: GIT_TIMEOUT_MS,
    env,
  });
  const stderr = typeof r.stderr === "string" ? r.stderr : "";
  return {
    status: r.status ?? 1,
    stdout: typeof r.stdout === "string" ? r.stdout : "",
    stderr: stderr || (r.error?.message ?? ""),
  };
};
const tightenPrivate = (dir: string): void => {
  const stat = lstatSync(dir, { throwIfNoEntry: false });
  if (stat === undefined || stat.isSymbolicLink() || !stat.isDirectory()) return;
  chmodSync(dir, 0o700);
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.isSymbolicLink()) continue;
    const child = join(dir, e.name);
    if (e.isDirectory()) tightenPrivate(child);
    else if (e.isFile()) chmodSync(child, 0o600);
  }
};
const runGit = (
  git: GitRunner,
  args: readonly string[],
  cwd: string,
  hint: string,
): GitCommandResult => {
  const res = git(args, cwd);
  if (res.status !== 0)
    throw new Error(`git ${args[0] ?? ""} failed: ${res.stderr.trim()}; action: ${hint}`);
  return res;
};
const ensureRepo = (
  git: GitRunner,
  fs: ShardFs,
  dir: string,
  remote: string,
  branch: string,
): void => {
  if (fs.lstat(`${dir}/.git`) !== undefined) return;
  if (fs.lstat(dir) === undefined) fs.mkdir(dir);
  runGit(git, ["init", "-b", branch], dir, "check git installation");
  runGit(git, ["remote", "add", "origin", remote], dir, "check remote path");
};
const fetchBranch = (git: GitRunner, cwd: string, branch: string): boolean => {
  const res = git(["fetch", "origin", branch], cwd);
  if (res.status === 0) return true;
  if (res.stderr.toLowerCase().includes("couldn't find remote ref")) return false;
  throw new Error(`git fetch failed: ${res.stderr.trim()}; action: check remote URL and access`);
};
const integrateOrigin = (git: GitRunner, cwd: string, branch: string): void => {
  if (git(["merge", "--ff-only", `origin/${branch}`], cwd).status === 0) return;
  const rebased = git(["rebase", `origin/${branch}`], cwd);
  if (rebased.status === 0) return;
  git(["rebase", "--abort"], cwd);
  git(["reset", "--hard", `origin/${branch}`], cwd);
  tightenPrivate(join(cwd, "shards"));
  throw new Error(`git rebase failed: ${rebased.stderr.trim()}; action: resolve git divergence`);
};
const needsPush = (git: GitRunner, cwd: string, branch: string): boolean => {
  const head = git(["rev-parse", "--verify", "HEAD"], cwd);
  if (head.status !== 0) return false;
  const remote = git(["rev-parse", "--verify", `origin/${branch}`], cwd);
  return remote.status !== 0 || head.stdout.trim() !== remote.stdout.trim();
};
const pushWithRebase = (git: GitRunner, cwd: string, branch: string): void => {
  const dirty = runGit(git, ["status", "--porcelain", "--", "shards"], cwd, "check git");
  if (dirty.stdout.trim() !== "") {
    runGit(git, ["add", "--", "shards"], cwd, "check git index");
    runGit(git, ["commit", "-m", "sync shards"], cwd, "check git user config");
  }
  if (!needsPush(git, cwd, branch)) return;
  for (let i = 0; i < MAX_PUSH_RETRIES; i++) {
    const pushed = git(["push", "origin", `HEAD:refs/heads/${branch}`], cwd);
    if (pushed.status === 0) return;
    if (!fetchBranch(git, cwd, branch))
      throw new Error(`git push failed: ${pushed.stderr.trim()}; action: check remote access`);
    integrateOrigin(git, cwd, branch);
    tightenPrivate(join(cwd, "shards"));
  }
  throw new Error(`git push exceeded ${String(MAX_PUSH_RETRIES)} retries; action: retry sync`);
};
/** Create a git-backed sync transport over a local bare repo or remote URL using ShardFs. */
export function createGitTransport(options: GitTransportOptions): SyncTransport {
  const { fs, workDir, remote, durable = true } = options;
  const branch = options.branch ?? "main";
  const git = options.git ?? defaultGit;
  const dir = createDirTransport(fs, workDir, durable);
  const lockSettings = { ...SHARD_DEFAULTS, layout: "sharded" as const, durable };
  const withWork = <T>(fn: () => T): T => {
    if (fs.lstat(workDir) === undefined) fs.mkdir(workDir);
    checkDir(fs, workDir);
    return withLock(fs, `${workDir}/${LOCK_FILE}`, lockSettings, () => {
      ensureRepo(git, fs, workDir, remote, branch);
      return fn();
    });
  };
  const syncRemote = (): void => {
    if (!fetchBranch(git, workDir, branch)) return;
    integrateOrigin(git, workDir, branch);
    tightenPrivate(join(workDir, "shards"));
  };
  return {
    ...dir,
    readLog: (s) => withWork(() => dir.readLog(s)),
    writeLog: (s, b, sz) => withWork(() => dir.writeLog(s, b, sz)),
    readSnapshot: (s, m) => withWork(() => dir.readSnapshot(s, m)),
    writeSnapshot: (s, m, b) => withWork(() => dir.writeSnapshot(s, m, b)),
    listSnapshots: (shard) => {
      const rel = `shards/${shard.host}/${shard.repo}/${SNAPSHOT_DIR}`;
      if (fs.lstat(`${workDir}/${rel}`) === undefined) return [];
      checkDir(fs, `${workDir}/${rel}`);
      const out = git(["ls-files", rel], workDir);
      return out.status !== 0
        ? []
        : out.stdout
            .split("\n")
            .map((l) => snapshotMonthFromPath(l.trim()))
            .filter((m): m is string => m !== undefined)
            .sort();
    },
    pull: () => withWork(syncRemote),
    push: () => withWork(() => pushWithRebase(git, workDir, branch)),
  };
}
type Target = Omit<SyncTransport, "listShards" | "pull" | "push">;
const syncShard = (src: Target, dst: Target, shard: ShardId, res: SyncResult): boolean => {
  const key = shardKey(shard);
  const srcLog = src.readLog(shard);
  let logUpdated = false;
  if (srcLog !== undefined && srcLog.length > 0) {
    const current = dst.readLog(shard) ?? ZERO;
    if (!bytesPrefix(current, srcLog)) {
      if (!bytesPrefix(srcLog, current))
        throw new Error(`Shard log ${key} diverged; action: inspect both logs`);
      dst.writeLog(shard, srcLog.subarray(current.length), current.length);
      res.logsUpdated.push(key);
      logUpdated = true;
    }
  }
  for (const m of src.listSnapshots(shard)) {
    const bytes = src.readSnapshot(shard, m);
    if (bytes === undefined) continue;
    const existing = dst.readSnapshot(shard, m);
    if (existing !== undefined) {
      if (dst.digest(existing) !== dst.digest(bytes))
        throw new Error(`Snapshot mismatch for ${key} ${m}; action: inspect both`);
      continue;
    }
    dst.writeSnapshot(shard, m, bytes);
    res.snapshotsUpdated.push(`${key}/${m}`);
  }
  return logUpdated;
};
const tryPull = (t: SyncTransport, res: SyncResult): SyncResult | undefined => {
  try {
    t.pull?.();
    return undefined;
  } catch (error) {
    return { ...res, errors: [formatErr("transport", error)] };
  }
};
/** Pull immutable peer shard logs and verified monthly snapshots into the local root. */
export function syncPull(options: SyncOptions): SyncResult {
  const { root, host, fs, settings, transport } = options;
  const res = emptyResult();
  const local = createDirTransport(fs, root, settings.durable);
  const pullErr = tryPull(transport, res);
  if (pullErr !== undefined) return pullErr;
  for (const shard of transport.listShards()) {
    const key = shardKey(shard);
    if (shard.host === host) {
      res.skipped.push(key);
      continue;
    }
    try {
      withShardLock(fs, root, shard, settings, () => {
        if (syncShard(transport, local, shard, res) && options.observe !== undefined)
          for (const e of readLog(fs, `${shardDir(root, shard)}/${LOG_FILE}`, origin(key)).entries)
            options.observe(e.record.hlc);
      });
    } catch (error) {
      res.errors.push(formatErr(key, error));
    }
  }
  return res;
}
/** Push local host shard logs and verified monthly snapshots to the sync transport. */
export function syncPush(options: SyncOptions): SyncResult {
  const { root, host, fs, settings, transport } = options;
  const res = emptyResult();
  const local = createDirTransport(fs, root, settings.durable);
  const pullErr = tryPull(transport, res);
  if (pullErr !== undefined) return pullErr;
  for (const shard of local.listShards()) {
    const key = shardKey(shard);
    if (shard.host !== host) {
      res.skipped.push(key);
      continue;
    }
    try {
      withShardLock(fs, root, shard, settings, () => {
        syncShard(local, transport, shard, res);
      });
    } catch (error) {
      res.errors.push(formatErr(key, error));
    }
  }
  try {
    transport.push?.();
  } catch (error) {
    res.errors.push(formatErr("transport", error));
  }
  return res;
}
/** Pull peer shards and push local host shards in one pass. */
export function syncBidirectional(options: SyncOptions): {
  readonly pulled: SyncResult;
  readonly pushed: SyncResult;
} {
  return { pulled: syncPull(options), pushed: syncPush(options) };
}
