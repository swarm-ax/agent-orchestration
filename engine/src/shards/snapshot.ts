// Immutable monthly snapshot sealer for shard event logs.
//
// Each sealed month is stored under `<root>/shards/<host>/<repo>/snapshots/events-YYYY-MM.snap.json`
// with a self-verifying SHA-256 digest over the canonical snapshot payload and an events digest
// over the month's valid records sorted by `(hlc, canonicalJson)`.
import { LocalShardBackend, type BackendOptions } from "./backend.ts";
import { decode, onlyChars } from "./hlc.ts";
import { LOCK_FILE, LOG_FILE, shardDir, shardKey, type ShardId } from "./layout.ts";
import { origin, readLog, type ShardRecord } from "./log.ts";
import {
  checkDir,
  checkSidecars,
  privateDir,
  withPrivate,
  type FileInfo,
  type ShardFs,
} from "./safe-fs.ts";

export const SNAPSHOT_DIR = "snapshots";
export const SNAPSHOT_SCHEMA = 1;

export type SnapshotPayload = {
  readonly schema: typeof SNAPSHOT_SCHEMA;
  readonly shard: string;
  readonly month: string;
  readonly count: number;
  readonly firstHlc: string;
  readonly lastHlc: string;
  readonly sealedUpToHlc: string;
  readonly byKind: Readonly<Record<string, number>>;
  readonly eventsSha256: string;
};

export type MonthlySnapshot = SnapshotPayload & {
  readonly sha256: string;
};

export type SealOptions = Omit<BackendOptions, "now"> & {
  readonly shard: ShardId;
  readonly before: string;
  readonly now?: () => number;
  readonly allowOpenMonth?: boolean;
};

export type SealAllOptions = Omit<BackendOptions, "now"> & {
  readonly before: string;
  readonly now?: () => number;
  readonly allowOpenMonth?: boolean;
};

export type SealShardResult = {
  readonly shard: string;
  readonly sealed: MonthlySnapshot[];
  readonly skipped: string[];
  readonly error?: string;
};

export type VerifySnapshotResult =
  | { readonly ok: true; readonly snapshot: MonthlySnapshot }
  | { readonly ok: false; readonly reason: string };

const DIGITS = "0123456789";
const SNAPSHOT_KEYS = new Set([
  "schema",
  "shard",
  "month",
  "count",
  "firstHlc",
  "lastHlc",
  "sealedUpToHlc",
  "byKind",
  "eventsSha256",
  "sha256",
]);
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

function defineCount(target: Record<string, number>, key: string, value: number): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function monthFromWall(wall: number): string {
  const date = new Date(wall);
  const year = date.getUTCFullYear();
  if (!Number.isFinite(year) || year < 0 || year > 9999)
    throw new RangeError(
      `HLC year ${String(year)} out of supported YYYY-MM range (0000-9999); action: fix the source clock`,
    );
  return `${String(year).padStart(4, "0")}-${String(date.getUTCMonth() + 1).padStart(2, "0")}`;
}

function assertCutoff(before: string, now: (() => number) | undefined, allowOpen: boolean): void {
  assertMonth(before);
  if (allowOpen) return;
  const current = monthFromWall((now ?? Date.now)());
  if (before > current)
    throw new RangeError(
      `Cannot seal open UTC month (cutoff "${before}" is after current month "${current}"); action: pass before <= "${current}" or set allowOpenMonth: true`,
    );
}

/** Extract the `YYYY-MM` month from a snapshot filename `events-YYYY-MM.snap.json`. */
export function snapshotMonthFromPath(path: string): string | undefined {
  const name = path.slice(path.lastIndexOf("/") + 1);
  if (!name.startsWith("events-") || !name.endsWith(".snap.json")) return undefined;
  const month = name.slice("events-".length, -".snap.json".length);
  return validMonth(month) ? month : undefined;
}

function checkSnapshotDir(fs: ShardFs, path: string): void {
  const slash = path.lastIndexOf("/");
  if (slash <= 0) return;
  const dir = path.slice(0, slash);
  if (dir.endsWith(`/${SNAPSHOT_DIR}`) && fs.lstat(dir) !== undefined) checkDir(fs, dir);
}

export function validMonth(month: string): boolean {
  if (month.length !== 7 || month.charAt(4) !== "-") return false;
  const year = month.slice(0, 4);
  const part = month.slice(5, 7);
  if (!onlyChars(year, DIGITS) || !onlyChars(part, DIGITS)) return false;
  const num = Number.parseInt(part, 10);
  return num >= 1 && num <= 12;
}

function assertMonth(month: string): void {
  if (!validMonth(month))
    throw new RangeError(`Invalid month "${month}"; action: pass a UTC month formatted as YYYY-MM`);
}

/** Return the UTC `YYYY-MM` bucket for an encoded HLC stamp. */
export function monthOfHlc(hlc: string): string {
  const parsed = decode(hlc);
  if (parsed === undefined) throw new RangeError("Invalid HLC stamp; action: pass an encoded HLC");
  return monthFromWall(parsed.wall);
}

export function snapshotPath(root: string, shard: ShardId, month: string): string {
  assertMonth(month);
  return `${shardDir(root, shard)}/${SNAPSHOT_DIR}/events-${month}.snap.json`;
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function recordKind(record: ShardRecord): string {
  const event = record.event;
  if (typeof event === "string" && event.length > 0) return event;
  const kind = record.kind;
  if (typeof kind === "string" && kind.length > 0) return kind;
  return "unknown";
}

function recordKey(record: ShardRecord): [string, string] {
  return [record.hlc, canonicalJson(record)];
}

function compareKeys(a: [string, string], b: [string, string]): number {
  if (a[0] !== b[0]) return a[0] < b[0] ? -1 : 1;
  return a[1] === b[1] ? 0 : a[1] < b[1] ? -1 : 1;
}

/** Build a deterministic, self-verifying monthly snapshot from valid records in one month. */
export function snapshotSummary(
  shard: ShardId,
  month: string,
  records: readonly ShardRecord[],
  digest: (bytes: Uint8Array) => string,
): MonthlySnapshot {
  assertMonth(month);
  if (records.length === 0)
    throw new RangeError(
      `Cannot seal empty month ${month} for ${shardKey(shard)}; action: pass at least one record`,
    );
  const keyed = records.map((record) => ({ record, key: recordKey(record) }));
  keyed.sort((a, b) => compareKeys(a.key, b.key));
  const counts = new Map<string, number>();
  for (const { record } of keyed) {
    const kind = recordKind(record);
    counts.set(kind, (counts.get(kind) ?? 0) + 1);
  }
  const byKind: Record<string, number> = {};
  for (const [kind, count] of [...counts.entries()].sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  ))
    defineCount(byKind, kind, count);
  const first = keyed[0];
  const last = keyed[keyed.length - 1];
  if (first === undefined || last === undefined)
    throw new RangeError(
      `Cannot seal empty month ${month} for ${shardKey(shard)}; action: pass at least one record`,
    );
  const firstHlc = first.key[0];
  const lastHlc = last.key[0];
  const eventsText = keyed.map((entry) => entry.key[1]).join("\n") + "\n";
  const payload: SnapshotPayload = {
    schema: SNAPSHOT_SCHEMA,
    shard: shardKey(shard),
    month,
    count: keyed.length,
    firstHlc,
    lastHlc,
    sealedUpToHlc: lastHlc,
    byKind,
    eventsSha256: digest(encoder.encode(eventsText)),
  };
  return { ...payload, sha256: digest(encoder.encode(canonicalJson(payload))) };
}

function isStringRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseByKind(raw: unknown): Record<string, number> | undefined {
  if (!isStringRecord(raw)) return undefined;
  const byKind: Record<string, number> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) return undefined;
    defineCount(byKind, key, value);
  }
  return byKind;
}

function extractPayload(raw: Record<string, unknown>, path: string): SnapshotPayload | undefined {
  for (const key of Object.keys(raw))
    if (!SNAPSHOT_KEYS.has(key))
      throw new Error(
        `Unknown field "${key}" in snapshot ${path}; action: inspect or rebuild the snapshot`,
      );
  const byKind = parseByKind(raw.byKind);
  if (
    raw.schema !== SNAPSHOT_SCHEMA ||
    typeof raw.shard !== "string" ||
    typeof raw.month !== "string" ||
    !validMonth(raw.month) ||
    typeof raw.count !== "number" ||
    !Number.isSafeInteger(raw.count) ||
    raw.count <= 0 ||
    typeof raw.firstHlc !== "string" ||
    typeof raw.lastHlc !== "string" ||
    typeof raw.sealedUpToHlc !== "string" ||
    typeof raw.eventsSha256 !== "string" ||
    byKind === undefined
  )
    return undefined;
  const pathMonth = snapshotMonthFromPath(path);
  if (pathMonth !== undefined && pathMonth !== raw.month)
    throw new Error(
      `Snapshot month "${raw.month}" does not match filename month "${pathMonth}" at ${path}; action: inspect or rebuild the snapshot`,
    );
  return {
    schema: SNAPSHOT_SCHEMA,
    shard: raw.shard,
    month: raw.month,
    count: raw.count,
    firstHlc: raw.firstHlc,
    lastHlc: raw.lastHlc,
    sealedUpToHlc: raw.sealedUpToHlc,
    byKind,
    eventsSha256: raw.eventsSha256,
  };
}

/** Read and structurally parse a snapshot file, returning undefined if it is missing. */
export function readSnapshot(fs: ShardFs, path: string): MonthlySnapshot | undefined {
  checkSnapshotDir(fs, path);
  return withPrivate(
    fs,
    path,
    "read",
    (handle, info) => {
      const text = decoder.decode(fs.read(handle, 0, info.size));
      const parsed: unknown = JSON.parse(text);
      if (!isStringRecord(parsed) || typeof parsed.sha256 !== "string")
        throw new Error(`Invalid snapshot at ${path}; action: inspect or rebuild the snapshot`);
      const payload = extractPayload(parsed, path);
      if (payload === undefined)
        throw new Error(`Invalid snapshot at ${path}; action: inspect or rebuild the snapshot`);
      return { ...payload, sha256: parsed.sha256 };
    },
    () => undefined,
  );
}

/** Verify that a snapshot file exists, parses cleanly, and matches its self-digest. */
export function verifySnapshot(fs: ShardFs, path: string): VerifySnapshotResult {
  try {
    const snapshot = readSnapshot(fs, path);
    if (snapshot === undefined) return { ok: false, reason: `Missing snapshot at ${path}` };
    const { sha256, ...payload } = snapshot;
    const expected = fs.digest(encoder.encode(canonicalJson(payload)));
    if (sha256 !== expected)
      return { ok: false, reason: `Digest mismatch in ${path}: expected ${expected}` };
    return { ok: true, snapshot };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
}

function writeSnapshot(
  fs: ShardFs,
  snapDir: string,
  path: string,
  snapshot: MonthlySnapshot,
  durable: boolean,
): void {
  withPrivate(fs, path, "append", (handle, info: FileInfo) => {
    if (info.size > 0)
      throw new Error(
        `Snapshot ${path} already has contents; action: verify it instead of overwriting`,
      );
    fs.write(handle, encoder.encode(`${JSON.stringify(snapshot)}\n`));
    if (durable) fs.sync(handle);
    if (durable) fs.syncDir(snapDir);
  });
}

function bucketRecords(
  records: readonly ShardRecord[],
  before: string,
): Map<string, ShardRecord[]> {
  const buckets = new Map<string, ShardRecord[]>();
  for (const record of records) {
    const month = monthOfHlc(record.hlc);
    if (month >= before) continue;
    const list = buckets.get(month);
    if (list === undefined) buckets.set(month, [record]);
    else list.push(record);
  }
  return buckets;
}

/** Seal every month strictly before `before` (`YYYY-MM`) for one local host shard. */
export function sealShard(options: SealOptions): SealShardResult {
  const { fs, settings, root, host, shard, before } = options;
  if (shard.host !== host)
    throw new Error("Peer shards are read-only; action: seal only the local host's shards");
  assertCutoff(before, options.now, options.allowOpenMonth === true);
  const key = shardKey(shard);
  const dir = shardDir(root, shard);
  if (!privateDir(fs, root, dir, false, false)) return { shard: key, sealed: [], skipped: [] };
  const lock = `${dir}/${LOCK_FILE}`;
  const expected = withPrivate(fs, lock, "append", (_, info) => info);
  checkSidecars(fs, lock);
  return fs.lock(lock, expected, settings, () => {
    const read = readLog(fs, `${dir}/${LOG_FILE}`, origin(key));
    const buckets = bucketRecords(
      read.entries.map((entry) => entry.record),
      before,
    );
    const months = [...buckets.keys()].sort();
    const sealed: MonthlySnapshot[] = [];
    const skipped: string[] = [];
    if (months.length === 0) return { shard: key, sealed, skipped };
    const snapDir = `${dir}/${SNAPSHOT_DIR}`;
    privateDir(fs, root, snapDir, settings.durable);
    for (const month of months) {
      const records = buckets.get(month);
      if (records === undefined || records.length === 0) continue;
      const target = snapshotPath(root, shard, month);
      const summary = snapshotSummary(shard, month, records, (b) => fs.digest(b));
      const existing = fs.lstat(target);
      if (existing !== undefined) {
        const checked = verifySnapshot(fs, target);
        if (!checked.ok || checked.snapshot.sha256 !== summary.sha256)
          throw new Error(
            `Snapshot mismatch for ${key} ${month}; action: inspect ${target} and rebuild from log`,
          );
        skipped.push(month);
        continue;
      }
      writeSnapshot(fs, snapDir, target, summary, settings.durable);
      sealed.push(summary);
    }
    return { shard: key, sealed, skipped };
  });
}

/** Discover and seal all local host shards for months strictly before `before`. */
export function sealAllShards(options: SealAllOptions): SealShardResult[] {
  assertCutoff(options.before, options.now, options.allowOpenMonth === true);
  const backend = new LocalShardBackend({ ...options, now: options.now ?? (() => 0) });
  const local = backend.discover().filter((shard) => shard.host === options.host);
  return local.map((shard) => {
    try {
      return sealShard({ ...options, shard });
    } catch (error) {
      const key = shardKey(shard);
      const reason = error instanceof Error ? error.message : String(error);
      return {
        shard: key,
        sealed: [],
        skipped: [],
        error: reason.includes("action:")
          ? reason
          : `Failed to seal ${key}: ${reason}; action: inspect or rebuild the shard snapshot`,
      };
    }
  });
}
