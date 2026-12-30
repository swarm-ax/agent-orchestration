import { decode, encode, receive, send, validNode, zero, type Hlc } from "./hlc.ts";
import { LOCK_FILE, LOG_FILE, shardDir, shardKey, validRepo, type ShardId } from "./layout.ts";
import { missingLog, origin, readLog, tail, type ReadResult, type Watermark } from "./log.ts";
import { checkSidecars, privateDir, verifiedDir, withPrivate, type ShardFs } from "./safe-fs.ts";
import type { ShardSettings } from "./settings.ts";

export type Body = Readonly<Record<string, unknown>>;
/** `offset` is where the first new record starts, or -1 when nothing was appended. */
export type AppendResult = { readonly stamps: string[]; readonly offset: number };

/**
 * Sharded storage: one append-only log per (host, repository); each host writes only its own.
 * Every directory and file access goes through the safe file layer (safe-fs.ts).
 */
export interface StorageBackend {
  append(shard: ShardId, bodies: readonly Body[]): AppendResult;
  read(shard: ShardId, from?: Watermark): ReadResult;
  discover(): ShardId[];
  /** Merge a peer stamp into the local clock so later stamps order after it. */
  observe(stamp: string): void;
}

export type BackendOptions = {
  readonly root: string;
  readonly host: string;
  readonly fs: ShardFs;
  readonly settings: ShardSettings;
  readonly now: () => number;
};

const encoder = new TextEncoder();
// Closes a torn tail with a NUL, which JSON rejects, so the torn bytes always read as torn.
const SEAL = "\u0000\n";

function parsed(stamp: string): Hlc {
  const value = decode(stamp);
  if (value === undefined) throw new RangeError("Invalid HLC stamp; action: pass an encoded HLC");
  return value;
}

export class LocalShardBackend implements StorageBackend {
  private readonly options: BackendOptions;
  private clock: Hlc;

  constructor(options: BackendOptions) {
    if (!validNode(options.host))
      throw new RangeError("Invalid host id; action: use 1-64 characters from [0-9A-Za-z_]");
    this.options = options;
    this.clock = zero(options.host);
  }

  append(shard: ShardId, bodies: readonly Body[]): AppendResult {
    const { fs, settings, host, now } = this.options;
    if (shard.host !== host)
      throw new Error("Peer shards are read-only; action: append only to the local host's shards");
    if (bodies.some((body) => Object.hasOwn(body, "hlc")))
      throw new Error("Bodies must not carry hlc; action: drop the field, append stamps it");
    if (bodies.length === 0) return { stamps: [], offset: -1 };
    const dir = shardDir(this.options.root, shard);
    privateDir(fs, this.options.root, dir, settings.durable);
    const lock = `${dir}/${LOCK_FILE}`;
    const expected = withPrivate(fs, lock, "append", (_, info) => info);
    checkSidecars(fs, lock);
    return fs.lock(lock, expected, settings, () =>
      withPrivate(fs, `${dir}/${LOG_FILE}`, "append", (handle, info) => {
        const end = tail(fs, handle, info.size);
        if (end.stamp !== undefined)
          this.clock = receive(this.clock, parsed(end.stamp), now(), Number.POSITIVE_INFINITY);
        const stamps: string[] = [];
        let text = end.sealed ? "" : SEAL;
        for (const body of bodies) {
          this.clock = send(this.clock, now());
          const hlc = encode(this.clock);
          stamps.push(hlc);
          text += `${JSON.stringify({ hlc, ...body })}\n`;
        }
        fs.write(handle, encoder.encode(text));
        if (settings.durable) fs.sync(handle);
        if (settings.durable && info.size === 0) fs.syncDir(dir);
        return { stamps, offset: info.size + (end.sealed ? 0 : SEAL.length) };
      }),
    );
  }

  read(shard: ShardId, from?: Watermark): ReadResult {
    const key = shardKey(shard);
    if (from !== undefined && from.shard !== key)
      throw new RangeError("Watermark belongs to another shard; action: pass that shard's mark");
    const { fs, root } = this.options;
    const dir = shardDir(root, shard);
    const mark = from ?? origin(key);
    if (!privateDir(fs, root, dir, false, false)) return missingLog(mark);
    return readLog(fs, `${dir}/${LOG_FILE}`, mark);
  }

  discover(): ShardId[] {
    const { fs, root } = this.options;
    const base = `${root}/shards`;
    const shards: ShardId[] = [];
    if (!verifiedDir(fs, root, base)) return shards;
    for (const host of fs.directories(base).filter(validNode).sort()) {
      if (!verifiedDir(fs, root, `${base}/${host}`)) continue;
      for (const repo of fs.directories(`${base}/${host}`).filter(validRepo).sort()) {
        const dir = `${base}/${host}/${repo}`;
        if (verifiedDir(fs, root, dir) && fs.lstat(`${dir}/${LOG_FILE}`)?.kind === "file")
          shards.push({ host, repo });
      }
    }
    return shards;
  }

  observe(stamp: string): void {
    const { now, settings } = this.options;
    this.clock = receive(this.clock, parsed(stamp), now(), settings.maxDriftMs);
  }
}

/** `layout: single` (default) returns undefined: keep today's single-host ledger. */
export function shardedBackend(options: BackendOptions): StorageBackend | undefined {
  return options.settings.layout === "sharded" ? new LocalShardBackend(options) : undefined;
}
