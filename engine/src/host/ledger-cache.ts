import { Buffer, isUtf8 } from "node:buffer";
import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";

import { pyJsonLoads } from "../commands/landing/forge/py-json.ts";
import { BRACKETS, hasBareCarriageReturn, lineEnd } from "../commands/ledger/reader.ts";
import { parseJson } from "../commands/selection/io.ts";
import { strip as pyStrip } from "../core/yaml.ts";
import { savesNoCache } from "../slice-router/wrote.ts";
import type { Row } from "./ledger.ts";

export const LEDGER_SUMMARY_FORMAT = 1;
const ANCHOR_BYTES = 4096;
const CHUNK_BYTES = 256 * 1024;
const MAX_CACHE_BYTES = 128 * 1024 * 1024;
const RACY_STAT_NS = 2_000_000_000n;
const EVENT_KEY = Buffer.from('"event"');
const GAP: ReadonlySet<number> = new Set([0x20, 0x09, 0x3a]);
const { O_CREAT, O_EXCL, O_NOFOLLOW, O_NONBLOCK, O_RDONLY, O_WRONLY } = fs.constants;
let writeSeq = 0;

type Env = Readonly<Record<string, string | undefined>>;
export type LedgerSummarySpec = {
  readonly strict: true;
  readonly legacyRefs?: true;
  readonly keptEvents: readonly string[];
  readonly unrankedEvents: readonly string[];
};
export type ArchiveKey = {
  readonly size: string;
  readonly dev: string;
  readonly ino: string;
  readonly mtimeNs: string;
  readonly ctimeNs: string;
  readonly format: number;
  readonly anchorHash: string;
};
type Acc = {
  rows: Row[];
  unranked: Row[];
  line_count: number;
  strict_invalid: boolean;
  retained_chars: number;
};
export type ArchiveSummary = Readonly<Acc> & { readonly key: ArchiveKey; readonly version: string };
export type PendingArchiveWrite = {
  readonly archivePath: string;
  readonly summary: ArchiveSummary;
};
export type LoadedArchive = {
  readonly archivePath: string;
  readonly summary: ArchiveSummary;
  readonly hit: boolean;
  readonly pending?: PendingArchiveWrite;
};
export type ArchiveBatch = Acc & {
  readonly hits: number;
  readonly misses: number;
  readonly retained_exceeded: boolean;
  readonly pending: readonly PendingArchiveWrite[];
};
export type LoadOptions = {
  readonly reviewLines?: boolean;
  readonly stopOnInvalid?: boolean;
  readonly maxRetainedChars?: number;
  readonly afterRead?: () => void;
  readonly nowNs?: () => bigint;
};
export type ReducedArchiveSpec<T> = {
  readonly id: string;
  readonly version: number;
  readonly reduce: (fd: number) => T;
  readonly parse: (value: unknown) => T | undefined;
  readonly canPersist?: (value: T) => boolean;
  readonly memo?: Map<string, ReducedArchiveResult<T>>;
};
export type PendingReducedWrite = {
  readonly archivePath: string;
  readonly version: string;
  readonly payload: string;
  readonly mtimeNs: string;
  readonly ctimeNs: string;
};
export type ReducedArchiveResult<T> = {
  readonly value: T;
  readonly hit: boolean;
  readonly pending?: PendingReducedWrite;
};

// One command's retries read the same archives again. Inside `withArchiveMemo` a summary is kept by
// cache file, version and archive key, so a changed archive or another cache folder never meets it.
// Readers share the kept rows: they must not write to them.
const summaryMemo = new Map<string, LoadedArchive>();
const governanceMemo = new Map<string, ReducedArchiveResult<GovernanceArchiveSummary>>();
let memoScopes = 0;
export function withArchiveMemo<T>(run: () => T): T {
  memoScopes++;
  try {
    return run();
  } finally {
    if (--memoScopes === 0) {
      summaryMemo.clear();
      governanceMemo.clear();
    }
  }
}

export function clearArchiveMemo(): void {
  summaryMemo.clear();
  governanceMemo.clear();
}
/** `undefined` outside a scope, and for an archive too fresh for its stamp to be trusted. */
const memoSlot = (cacheFile: string | undefined, version: string, key: ArchiveKey) =>
  cacheFile === undefined || memoScopes === 0
    ? undefined
    : [cacheFile, version, JSON.stringify(key)].join("\0");

const recall = <T>(memo: Map<string, T> | undefined, slot: string | undefined): T | undefined =>
  memo === undefined || slot === undefined ? undefined : memo.get(slot);

const isObj = (v: unknown): v is Row => typeof v === "object" && v !== null && !Array.isArray(v);
const isInt = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const sha256 = (v: string): string => createHash("sha256").update(v, "utf8").digest("hex");
const mkAcc = (): Acc => ({
  rows: [],
  unranked: [],
  line_count: 0,
  strict_invalid: false,
  retained_chars: 0,
});
const statStamp = (s: fs.BigIntStats): string =>
  `${s.size}:${s.dev}:${s.ino}:${s.mtimeNs}:${s.ctimeNs}`;
export const hasLossyNumber = (v: unknown): boolean =>
  (typeof v === "number" && (Object.is(v, -0) || !Number.isFinite(v))) ||
  (Array.isArray(v) ? v.some(hasLossyNumber) : isObj(v) && Object.values(v).some(hasLossyNumber));

const defaultNowNs = (): bigint => BigInt(Date.now()) * 1_000_000n;
const isRacyNs = (mtimeNs: bigint, ctimeNs: bigint, nowNs: bigint): boolean =>
  nowNs - (mtimeNs > ctimeNs ? mtimeNs : ctimeNs) <= RACY_STAT_NS;
const requireStrict = (spec: LedgerSummarySpec): void => {
  if (!Object.is(spec.strict, true)) throw new Error("ledger summary cache requires strict: true");
};

export function summaryVersion(spec: LedgerSummarySpec): string {
  requireStrict(spec);
  const s = (e: readonly string[]) => [...new Set(e)].sort();
  return sha256(
    JSON.stringify([
      LEDGER_SUMMARY_FORMAT,
      s(spec.keptEvents),
      s(spec.unrankedEvents),
      spec.legacyRefs === true,
    ]),
  );
}

export function ledgerCacheDir(env: Env): string | undefined {
  for (const [raw, sfx] of [
    [env.XDG_CACHE_HOME ?? "", ""],
    [env.HOME ?? "", ".cache"],
  ] as const) {
    const base = pyStrip(raw);
    if (base !== "" && isAbsolute(base))
      return join(base, sfx, "agent-orchestration", "ledger-summary");
  }
  return undefined;
}

function canonicalArchivePath(archivePath: string): string {
  try {
    return join(fs.realpathSync(dirname(archivePath)), basename(archivePath));
  } catch {
    return archivePath;
  }
}

export function cachePathForArchive(archivePath: string, env: Env): string | undefined {
  const dir = ledgerCacheDir(env);
  if (dir === undefined) return undefined;
  return join(dir, `${sha256(canonicalArchivePath(archivePath))}.json`);
}

function reducedCachePath(archivePath: string, version: string, env: Env): string | undefined {
  const dir = ledgerCacheDir(env);
  if (dir === undefined) return undefined;
  return join(dir, `${sha256(canonicalArchivePath(archivePath))}.${version.slice(0, 16)}.json`);
}

// Keep unknown legacy events visible to the identity scan, never to ranking.
export function legacyRef(row: Row): boolean {
  return (
    row.event !== "usage" &&
    row.event !== "gate" &&
    typeof row.ref === "string" &&
    row.ref_identity === undefined &&
    typeof row.repo === "string"
  );
}

const validRows = (
  value: unknown,
  allowed: ReadonlySet<unknown>,
  ranked?: ReadonlySet<unknown>,
): value is Row[] =>
  Array.isArray(value) &&
  value.every(
    (item) =>
      isObj(item) &&
      (allowed.has(item.event) ||
        (ranked !== undefined && !ranked.has(item.event) && legacyRef(item))),
  );

function computeAnchor(fd: number, size: number): string {
  const length = Math.min(ANCHOR_BYTES, size);
  const hash = createHash("sha256");
  if (length === 0) return hash.digest("hex");
  const chunk = Buffer.allocUnsafe(length);
  for (const pos of [0, size - length]) {
    for (let done = 0; done < length;) {
      const read = fs.readSync(fd, chunk, done, length - done, pos + done);
      if (read <= 0) throw new Error("unexpected EOF while reading archive anchor");
      done += read;
    }
    hash.update(chunk);
  }
  return hash.digest("hex");
}

const keyMatches = (raw: unknown, exp: ArchiveKey): boolean =>
  isObj(raw) &&
  raw.format === exp.format &&
  raw.anchorHash === exp.anchorHash &&
  (["size", "dev", "ino", "mtimeNs", "ctimeNs"] as const).every((k) => raw[k] === exp[k]);

function buildArchiveKey(fd: number, before: fs.BigIntStats): ArchiveKey {
  return {
    size: before.size.toString(),
    dev: before.dev.toString(),
    ino: before.ino.toString(),
    mtimeNs: before.mtimeNs.toString(),
    ctimeNs: before.ctimeNs.toString(),
    format: LEDGER_SUMMARY_FORMAT,
    anchorHash: computeAnchor(fd, Number(before.size)),
  };
}

const hasNegZero = (v: unknown): boolean =>
  Object.is(v, -0) ||
  (Array.isArray(v) ? v.some(hasNegZero) : isObj(v) && Object.values(v).some(hasNegZero));

/** Ours alone to traverse or write, with no group/other access and no symlink indirection. */
function isPrivateCacheDir(dir: string): boolean {
  try {
    const info = fs.lstatSync(dir);
    const euid = process.geteuid?.() ?? info.uid;
    return info.isDirectory() && info.uid === euid && (info.mode & 0o077) === 0;
  } catch {
    return false;
  }
}

/** Ours alone to write, so no other user chose what it says. */
const privateFile = (info: fs.Stats): boolean =>
  info.uid === (process.geteuid?.() ?? info.uid) && (info.mode & 0o022) === 0;

/** The one size bound of a cache file: what is not read back is not written. */
const fitsCache = (bytes: number): boolean => bytes <= MAX_CACHE_BYTES;

function readCacheJson(cacheFile: string): Row | undefined {
  if (!isPrivateCacheDir(dirname(cacheFile))) return undefined;
  let fd: number | undefined;
  try {
    fd = fs.openSync(cacheFile, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    const info = fs.fstatSync(fd);
    if (!info.isFile() || !privateFile(info)) return undefined;
    if (!fitsCache(info.size)) return undefined;
    const bytes = fs.readFileSync(fd);
    // Decoding would turn a damaged byte into U+FFFD: a miss instead, and the archive is read.
    if (!isUtf8(bytes)) return undefined;
    const raw: unknown = JSON.parse(bytes.toString("utf8"));
    return isObj(raw) ? raw : undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function parseCachedEntry(
  cacheFile: string,
  key: ArchiveKey,
  version: string,
  kept: ReadonlySet<unknown>,
  unranked: ReadonlySet<unknown>,
  legacy: boolean,
): ArchiveSummary | undefined {
  const raw = readCacheJson(cacheFile);
  if (
    raw === undefined ||
    raw.version !== version ||
    !keyMatches(raw.key, key) ||
    !isInt(raw.line_count) ||
    !isInt(raw.retained_chars) ||
    typeof raw.strict_invalid !== "boolean" ||
    !validRows(raw.rows, kept) ||
    !validRows(raw.unranked, unranked, legacy ? kept : undefined)
  )
    return undefined;
  const { rows, unranked: aside, line_count, strict_invalid, retained_chars } = raw;
  return { key, version, rows, unranked: aside, line_count, strict_invalid, retained_chars };
}

function lineMayBeKept(
  block: Buffer,
  from: number,
  to: number,
  allNames: ReadonlySet<string>,
): boolean {
  for (let at = block.indexOf(EVENT_KEY, from); at >= 0 && at < to;) {
    let next = at + EVENT_KEY.length;
    while (next < to && GAP.has(block[next] ?? 0)) next++;
    if (next < to && block[next] === 0x22) {
      const end = block.indexOf(0x22, next + 1);
      if (end > 0 && end < to && allNames.has(block.toString("latin1", next + 1, end))) return true;
    }
    at = block.indexOf(EVENT_KEY, next);
  }
  return false;
}

function lineNeedsSlowParse(line: string): boolean {
  if (line.includes("\\") || (line.includes("{") && line.length >= BRACKETS)) return true;
  let digits = 0;
  for (let i = 0; i < line.length; i++) {
    const code = line.charCodeAt(i);
    if (code >= 48 && code <= 57) {
      if (++digits >= 200) return true;
    } else if (digits > 0 && (code === 69 || code === 101)) return true;
    else digits = 0;
  }
  return false;
}

type FilterSets = {
  legacy: boolean;
  kept: ReadonlySet<unknown>;
  unranked: ReadonlySet<unknown>;
  all: ReadonlySet<string>;
};

function processLine(block: Buffer, from: number, to: number, f: FilterSets, acc: Acc): void {
  acc.line_count++;
  const text = block.toString("utf8", from, to);
  if (pyStrip(text) === "") return;
  if (text.includes("\\u0000")) {
    acc.strict_invalid = true;
    return;
  }
  const slow = lineMayBeKept(block, from, to, f.all) || lineNeedsSlowParse(text);
  let value: unknown;
  try {
    value = slow ? parseJson(text) : JSON.parse(text);
  } catch {
    acc.strict_invalid = true;
    return;
  }
  if (!isObj(value)) acc.strict_invalid = true;
  else if (
    (slow && (f.kept.has(value.event) || f.unranked.has(value.event))) ||
    (f.legacy && legacyRef(value))
  ) {
    acc.retained_chars += text.length;
    (f.kept.has(value.event) ? acc.rows : acc.unranked).push(value);
  }
}

export function scanArchiveLines(
  fd: number,
  onLine: (block: Buffer, from: number, to: number) => void,
): void {
  let buffer = Buffer.allocUnsafe(CHUNK_BYTES);
  let held = 0;
  let offset = 0;
  for (let read = 1; read > 0;) {
    read = fs.readSync(fd, buffer, held, buffer.length - held, offset);
    offset += read;
    const end = held + read;
    const cut = read === 0 ? end : buffer.subarray(0, end).lastIndexOf(0x0a) + 1;
    if (cut > 0) {
      const block = buffer.subarray(0, cut);
      if (hasBareCarriageReturn(block)) throw new Error("ledger has carriage returns");
      if (!isUtf8(block)) throw new Error("the ledger is not UTF-8");
      for (let from = 0; from < block.length;) {
        const nl = block.indexOf(0x0a, from);
        const to = nl < 0 ? block.length : nl;
        onLine(block, from, lineEnd(block, from, to));
        from = to + 1;
      }
      buffer.copyWithin(0, cut, end);
    }
    held = end - cut;
    if (held === buffer.length) {
      const grown = Buffer.allocUnsafe(2 * held);
      buffer.copy(grown);
      buffer = grown;
    }
  }
}

function summarizeFd(fd: number, f: FilterSets): Acc {
  const acc = mkAcc();
  scanArchiveLines(fd, (block, from, to) => processLine(block, from, to, f, acc));
  return acc;
}

export function loadArchiveSummary(
  archivePath: string,
  spec: LedgerSummarySpec,
  env: Env,
  options: LoadOptions = {},
): LoadedArchive {
  const kept = new Set<unknown>(spec.keptEvents);
  const unranked = new Set<unknown>(spec.unrankedEvents);
  const allNames = new Set<string>([...spec.keptEvents, ...spec.unrankedEvents]);
  const version = summaryVersion(spec);
  const enabled = env.AO_LEDGER_CACHE !== "0";
  const fd = fs.openSync(archivePath, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    const before = fs.fstatSync(fd, { bigint: true });
    if (!before.isFile()) throw new Error("ledger segment is not a plain file");
    const key = buildArchiveKey(fd, before);
    const nowNs = options.nowNs ?? defaultNowNs;
    const target = enabled ? cachePathForArchive(archivePath, env) : undefined;
    const cacheFile = isRacyNs(before.mtimeNs, before.ctimeNs, nowNs()) ? undefined : target;
    const slot = memoSlot(cacheFile, version, key);
    const held = recall(summaryMemo, slot);
    if (held !== undefined) return { ...held, archivePath, hit: true };
    const keep = (loaded: LoadedArchive): LoadedArchive => {
      if (slot !== undefined) summaryMemo.set(slot, loaded);
      return loaded;
    };
    if (cacheFile !== undefined) {
      const cached = parseCachedEntry(
        cacheFile,
        key,
        version,
        kept,
        unranked,
        spec.legacyRefs === true,
      );
      if (cached !== undefined) return keep({ archivePath, summary: cached, hit: true });
    }
    const f: FilterSets = { legacy: spec.legacyRefs === true, kept, unranked, all: allNames };
    const summary: ArchiveSummary = { key, version, ...summarizeFd(fd, f) };
    options.afterRead?.();
    const after = fs.fstatSync(fd, { bigint: true });
    const stable =
      target !== undefined &&
      !hasNegZero(summary.rows) &&
      !hasNegZero(summary.unranked) &&
      statStamp(before) === statStamp(after);
    if (!stable) return { archivePath, summary, hit: false };
    return keep({ archivePath, summary, hit: false, pending: { archivePath, summary } });
  } finally {
    fs.closeSync(fd);
  }
}

export function loadArchiveSummaries(
  archivePaths: readonly string[],
  spec: LedgerSummarySpec,
  env: Env,
  options: LoadOptions = {},
): ArchiveBatch {
  requireStrict(spec);
  const pending: PendingArchiveWrite[] = [];
  const acc = mkAcc();
  let hits = 0;
  let misses = 0;
  let retained_exceeded = false;
  for (const archivePath of archivePaths) {
    const { hit, pending: item, summary } = loadArchiveSummary(archivePath, spec, env, options);
    if (hit) hits++;
    else misses++;
    if (item !== undefined) pending.push(item);
    for (const row of summary.rows) acc.rows.push(row);
    for (const row of summary.unranked) acc.unranked.push(row);
    acc.line_count += summary.line_count;
    acc.retained_chars += summary.retained_chars;
    if (options.maxRetainedChars !== undefined && acc.retained_chars > options.maxRetainedChars) {
      retained_exceeded = true;
      break;
    }
    if (summary.strict_invalid) {
      acc.strict_invalid = true;
      if (options.stopOnInvalid === true) break;
    }
  }
  return { ...acc, hits, misses, retained_exceeded, pending };
}

function writeCacheBytes(dir: string, target: string, data: Buffer): boolean {
  if (!fitsCache(data.length)) return false;
  const tmp = join(
    dir,
    `.ledger-summary.${process.pid}.${++writeSeq}.${randomBytes(6).toString("hex")}.tmp`,
  );
  let fd: number | undefined;
  try {
    fd = fs.openSync(tmp, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600);
    fs.fchmodSync(fd, 0o600);
    for (let at = 0; at < data.length;) {
      const done = fs.writeSync(fd, data, at, data.length - at);
      if (done <= 0) throw new Error("short write to ledger cache");
      at += done;
    }
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmp, target);
    return true;
  } catch {
    const close = (): void => {
      if (fd !== undefined) fs.closeSync(fd);
    };
    const remove = (): void => fs.rmSync(tmp, { force: true });
    for (const step of [close, remove]) {
      try {
        step();
      } catch {
        continue;
      }
    }
    return false;
  }
}

function writeOneSummary(dir: string, target: string, summary: ArchiveSummary): boolean {
  return writeCacheBytes(dir, target, Buffer.from(JSON.stringify(summary) + "\n", "utf8"));
}

export function loadArchiveReduced<T>(
  archivePath: string,
  spec: ReducedArchiveSpec<T>,
  env: Env,
  options: Pick<LoadOptions, "afterRead" | "nowNs"> = {},
): ReducedArchiveResult<T> {
  const version = sha256(JSON.stringify([LEDGER_SUMMARY_FORMAT, spec.id, spec.version]));
  const enabled = env.AO_LEDGER_CACHE !== "0";
  const fd = fs.openSync(archivePath, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    const before = fs.fstatSync(fd, { bigint: true });
    if (!before.isFile()) throw new Error("ledger segment is not a plain file");
    const key = buildArchiveKey(fd, before);
    const nowNs = options.nowNs ?? defaultNowNs;
    const cacheFile =
      enabled && !isRacyNs(before.mtimeNs, before.ctimeNs, nowNs())
        ? reducedCachePath(archivePath, version, env)
        : undefined;
    const slot = memoSlot(cacheFile, version, key);
    const held = recall(spec.memo, slot);
    if (held !== undefined) return { ...held, hit: true };
    const keep = (result: ReducedArchiveResult<T>): ReducedArchiveResult<T> => {
      if (slot !== undefined) spec.memo?.set(slot, result);
      return result;
    };
    if (cacheFile !== undefined) {
      const raw = readCacheJson(cacheFile);
      const cached =
        raw !== undefined && raw.version === version && keyMatches(raw.key, key)
          ? spec.parse(raw.data)
          : undefined;
      if (cached !== undefined) return keep({ value: cached, hit: true });
    }
    const value = spec.reduce(fd);
    options.afterRead?.();
    const after = fs.fstatSync(fd, { bigint: true });
    // A cache file is named only while the cache is enabled.
    const stable =
      cacheFile !== undefined &&
      !isRacyNs(after.mtimeNs, after.ctimeNs, nowNs()) &&
      (spec.canPersist === undefined || spec.canPersist(value)) &&
      statStamp(before) === statStamp(after);
    if (!stable) return { value, hit: false };
    const payload = JSON.stringify({ key, version, data: value }) + "\n";
    if (!fitsCache(Buffer.byteLength(payload, "utf8"))) return keep({ value, hit: false });
    const pending = { archivePath, version, payload, mtimeNs: key.mtimeNs, ctimeNs: key.ctimeNs };
    return keep({ value, hit: false, pending });
  } finally {
    fs.closeSync(fd);
  }
}

export function persistReducedWrites(
  pending: readonly PendingReducedWrite[],
  env: Env,
  options: Pick<LoadOptions, "nowNs"> = {},
): number {
  const dir = pending.length === 0 ? undefined : ensureCacheDir(env);
  if (dir === undefined) return 0;
  const now = (options.nowNs ?? defaultNowNs)();
  let written = 0;
  for (const item of pending) {
    if (isRacyNs(BigInt(item.mtimeNs), BigInt(item.ctimeNs), now)) continue;
    const target = reducedCachePath(item.archivePath, item.version, env);
    if (target !== undefined && writeCacheBytes(dir, target, Buffer.from(item.payload, "utf8")))
      written++;
  }
  return written;
}

function ensureCacheDir(env: Env): string | undefined {
  if (env.AO_LEDGER_CACHE === "0" || savesNoCache()) return undefined;
  const dir = ledgerCacheDir(env);
  if (dir === undefined) return undefined;
  try {
    if (fs.lstatSync(dir, { throwIfNoEntry: false }) !== undefined)
      return isPrivateCacheDir(dir) ? dir : undefined;
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    return isPrivateCacheDir(dir) ? dir : undefined;
  } catch {
    return undefined;
  }
}

export function persistArchiveSummaries(
  pending: readonly PendingArchiveWrite[],
  env: Env,
  options: Pick<LoadOptions, "nowNs"> = {},
): number {
  const nowNs = options.nowNs ?? defaultNowNs;
  let dir: string | undefined;
  let written = 0;
  for (const item of pending) {
    const { mtimeNs, ctimeNs } = item.summary.key;
    if (isRacyNs(BigInt(mtimeNs), BigInt(ctimeNs), nowNs())) continue;
    dir ??= ensureCacheDir(env);
    if (dir === undefined) return written;
    const target = cachePathForArchive(item.archivePath, env);
    if (target !== undefined && writeOneSummary(dir, target, item.summary)) written++;
  }
  return written;
}

/** 3 universally skipped events dropped by the `governance-summary` archive profile (design §4.1). */
export const GOVERNANCE_DROPPED_EVENTS: readonly string[] = ["usage", "gate", "quota-sample"];
const GOV_DROP: ReadonlySet<string> = new Set<string>(GOVERNANCE_DROPPED_EVENTS);
const isGovDropped = (v: unknown): boolean => typeof v === "string" && GOV_DROP.has(v);

export type GovernanceArchiveEntry = readonly [offset: number, row: Row];
export type GovernanceArchiveSummary = {
  readonly entries: readonly GovernanceArchiveEntry[];
  readonly lineCount: number;
  readonly retainedChars: number;
  readonly malformedLine: { readonly line: number } | null;
};
export type LoadedGovernanceArchive = {
  readonly archivePath: string;
  readonly summary: GovernanceArchiveSummary;
  readonly hit: boolean;
  readonly pending?: PendingReducedWrite;
};
export type GovernanceArchiveBatch = {
  readonly entries: GovernanceArchiveEntry[];
  readonly lineCount: number;
  readonly retainedChars: number;
  readonly firstMalformed: { readonly archivePath: string; readonly line: number } | null;
  readonly hits: number;
  readonly misses: number;
  readonly retainedExceeded: boolean;
  readonly pending: readonly PendingReducedWrite[];
};

const isGovEntry = (it: unknown, max: number): it is GovernanceArchiveEntry => {
  if (!Array.isArray(it) || it.length !== 2) return false;
  return isInt(it[0]) && it[0] < max && isObj(it[1]) && !isGovDropped(it[1].event);
};

function parseGovLine(block: Buffer, from: number, to: number): [Row, number] | null | undefined {
  const text = block.toString("utf8", from, to);
  if (pyStrip(text) === "") return undefined;
  if (text.includes("\\u0000")) return null;
  const fastDrop = lineMayBeKept(block, from, to, GOV_DROP) && !lineNeedsSlowParse(text);
  try {
    const first: unknown = fastDrop ? JSON.parse(text) : parseJson(text);
    if (!isObj(first)) return null;
    if (text.includes("\\") || JSON.stringify(first) !== text) pyJsonLoads(text, true, true);
    if (isGovDropped(first.event)) return undefined;
    const row = fastDrop ? parseJson(text) : first;
    return isObj(row) ? [row, text.length] : null;
  } catch {
    return null;
  }
}

const GOV_SPEC: ReducedArchiveSpec<GovernanceArchiveSummary> = {
  id: "governance-summary",
  version: 3,
  memo: governanceMemo,
  canPersist: (s) => !hasNegZero(s.entries),
  reduce(fd) {
    const entries: GovernanceArchiveEntry[] = [];
    let [lineCount, retainedChars] = [0, 0];
    let malformedLine: { readonly line: number } | null = null;
    scanArchiveLines(fd, (block, from, to) => {
      const offset = lineCount++;
      const res = parseGovLine(block, from, to);
      if (res === null) malformedLine ??= { line: lineCount };
      else if (res !== undefined) {
        retainedChars += res[1];
        entries.push([offset, res[0]]);
      }
    });
    return { entries, lineCount, retainedChars, malformedLine };
  },
  parse(v) {
    if (!isObj(v) || !isInt(v.lineCount) || !isInt(v.retainedChars) || !Array.isArray(v.entries))
      return undefined;
    const { lineCount, retainedChars, malformedLine: b } = v;
    const malformedLine =
      b === null ? null : isObj(b) && isInt(b.line) && b.line >= 1 ? { line: b.line } : undefined;
    return malformedLine !== undefined && v.entries.every((it) => isGovEntry(it, lineCount))
      ? { entries: v.entries, lineCount, retainedChars, malformedLine }
      : undefined;
  },
};

// Review readers apply their own strict/lax and exact JSON rules to these physical lines.
const REVIEW_SPEC: ReducedArchiveSpec<GovernanceArchiveSummary> = {
  ...GOV_SPEC,
  id: "review-lines",
  version: 1,
  reduce(fd) {
    const entries: GovernanceArchiveEntry[] = [];
    let [lineCount, retainedChars] = [0, 0];
    scanArchiveLines(fd, (block, from, to) => {
      const offset = lineCount++;
      const text = block.toString("utf8", from, to);
      if (text.includes("usage")) {
        try {
          const row: unknown = JSON.parse(text);
          if (isObj(row) && row.event === "usage") return;
        } catch {
          // Preserve malformed lines for the reader's validation mode.
        }
      }
      retainedChars += text.length;
      entries.push([offset, { text }]);
    });
    return { entries, lineCount, retainedChars, malformedLine: null };
  },
};

export function loadGovernanceArchive(
  archivePath: string,
  env: Env,
  options: Pick<LoadOptions, "afterRead" | "nowNs" | "reviewLines"> = {},
): LoadedGovernanceArchive {
  const {
    value: summary,
    hit,
    pending,
  } = loadArchiveReduced(
    archivePath,
    options.reviewLines === true ? REVIEW_SPEC : GOV_SPEC,
    env,
    options,
  );
  return { archivePath, summary, hit, ...(pending !== undefined ? { pending } : {}) };
}

export function loadGovernanceArchives(
  archivePaths: readonly string[],
  env: Env,
  options: LoadOptions = {},
): GovernanceArchiveBatch {
  const [entries, pending]: [GovernanceArchiveEntry[], PendingReducedWrite[]] = [[], []];
  let [lineCount, retainedChars, hits, misses, retainedExceeded] = [0, 0, 0, 0, false];
  let firstMalformed: { readonly archivePath: string; readonly line: number } | null = null;
  for (const archivePath of archivePaths) {
    const { hit, pending: item, summary } = loadGovernanceArchive(archivePath, env, { ...options });
    hits += Number(hit);
    misses += Number(!hit);
    if (item !== undefined) pending.push(item);
    for (const [offset, row] of summary.entries) {
      entries.push([
        lineCount + offset,
        options.reviewLines === true ? { ...row, archivePath, number: offset + 1 } : row,
      ]);
    }
    lineCount += summary.lineCount;
    retainedChars += summary.retainedChars;
    if (options.maxRetainedChars !== undefined && retainedChars > options.maxRetainedChars) {
      retainedExceeded = true;
      break;
    }
    if (summary.malformedLine !== null) {
      firstMalformed ??= { archivePath, line: summary.malformedLine.line };
      if (options.stopOnInvalid === true) break;
    }
  }
  return {
    entries,
    lineCount,
    retainedChars,
    firstMalformed,
    hits,
    misses,
    retainedExceeded,
    pending,
  };
}

export const persistGovernanceSummaries = (
  pending: readonly PendingReducedWrite[],
  env: Env,
  options: Pick<LoadOptions, "nowNs"> = {},
): number => persistReducedWrites(pending, env, options);
