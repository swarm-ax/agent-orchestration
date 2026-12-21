import { decode, encode, receive, send, validNode, zero, type Hlc } from "./hlc.ts";
import { LOCK_FILE, LOG_FILE, shardDir, shardKey, validRepo, type ShardId } from "./layout.ts";
import { origin, readLog, tail, type ReadResult, type ShardFs, type Watermark } from "./log.ts";
import type { ShardSettings } from "./settings.ts";

export type Body = Readonly<Record<string, unknown>>;
/** `offset` is where the first new record starts, or -1 when nothing was appended. */
export type AppendResult = { readonly stamps: string[]; readonly offset: number };

/** Sharded storage: one append-only log per (host, repository); each host writes only its own. */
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
    const path = `${dir}/${LOG_FILE}`;
    fs.ensureDir(dir, settings.durable);
    return fs.lock(`${dir}/${LOCK_FILE}`, settings, () => {
      const size = fs.stat(path)?.size ?? 0;
      const end = tail(fs, path, size);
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
      fs.append(path, encoder.encode(text), settings.durable);
      return { stamps, offset: size + (end.sealed ? 0 : SEAL.length) };
    });
  }

  read(shard: ShardId, from?: Watermark): ReadResult {
    const key = shardKey(shard);
    if (from !== undefined && from.shard !== key)
      throw new RangeError("Watermark belongs to another shard; action: pass that shard's mark");
    const path = `${shardDir(this.options.root, shard)}/${LOG_FILE}`;
    return readLog(this.options.fs, path, from ?? origin(key));
  }

  discover(): ShardId[] {
    const { fs, root } = this.options;
    const shards: ShardId[] = [];
    for (const host of fs.directories(`${root}/shards`).filter(validNode).sort())
      for (const repo of fs.directories(`${root}/shards/${host}`).filter(validRepo).sort())
        if (fs.stat(`${root}/shards/${host}/${repo}/${LOG_FILE}`) !== undefined)
          shards.push({ host, repo });
    return shards;
  }

  observe(stamp: string): void {
    const { now, settings } = this.options;
    this.clock = receive(this.clock, parsed(stamp), now(), settings.maxDriftMs);
  }
}

/** `layout: split` (default) returns undefined: keep today's single-host ledger. */
export function shardedBackend(options: BackendOptions): StorageBackend | undefined {
  return options.settings.layout === "sharded" ? new LocalShardBackend(options) : undefined;
}
