// Single-fd streaming ledger scanner and single-open fail-closed verifier (PR-J1, Part of #618).
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";

import { suffixesOf } from "../ledger/reader.ts";
import { deferNow } from "../shared/result.ts";
import {
  anchorArchive,
  anchorsFor,
  BIG,
  CHUNK,
  hashFd,
  keepAnchors,
  prefixIntact,
  sameInode,
  sameOrGrown,
  stampOf,
  verifyTail,
  wholeRowsFollow,
  type PrefixRead,
} from "./ledger-fd.ts";
import {
  ALWAYS_IRRELEVANT_EVENTS,
  captureLedgerRevision,
  DEFAULT_TAIL_MAX_BYTES,
  sameStamp,
  type LedgerRevision as Rev,
  type SegmentStamp as Stamp,
  type TailInvalidates as Inv,
} from "./tail-guard.ts";

export const DEFAULT_JOURNAL_MAX_HASH_BYTES = 32 * 1024 * 1024;
export const DEFAULT_MAX_RACY_ARCHIVE_HASH_BYTES = 4 * 1024 * 1024;
const RACY_NS = 2_000_000_000n;
const EMPTY_SHA = createHash("sha256").digest("hex");
const { O_NOFOLLOW, O_NONBLOCK, O_RDONLY } = fs.constants;

export class LedgerScan {
  constructor(real: string, archives: readonly string[], read: () => Iterable<Buffer>) {
    this.real = real;
    this.archives = archives;
    this.readActiveChunks = read;
  }
  readonly real: string;
  readonly archives: readonly string[];
  readonly readActiveChunks: () => Iterable<Buffer>;
}
export type LedgerRecorderOptions = {
  readonly maxHashBytes?: number;
  readonly maxRacyArchiveHashBytes?: number;
};
export type LedgerScanOptions = {
  /** Called when a racy archive exceeds `maxRacyArchiveHashBytes`. */
  readonly onRacyLargeArchive?: () => void;
};
export type LedgerVerifyOptions = {
  readonly invalidates?: Inv;
  readonly tailMaxBytes?: number;
  readonly maxHashBytes?: number;
  readonly beforeLedgerOpen?: () => void;
};

type ArchiveAnchor = string | Buffer;

type ActiveSnap = {
  readonly kind: "ledger";
  readonly loc: readonly [abs: string, dir: string, real: string];
  readonly rev: Rev;
  readonly open: Stamp | null;
  readonly read: PrefixRead;
  readonly racy: boolean;
  readonly racyArch: ReadonlyMap<string, ArchiveAnchor>;
};
type LedgerSnap =
  | {
      readonly kind: "missing";
      readonly loc: readonly [real: string, at: string, p: string, pReal: string];
    }
  | ActiveSnap;
const nowNs = (): bigint => BigInt(Date.now()) * 1_000_000n;
const isRacy = (st: Stamp, now: bigint): boolean =>
  now - (BigInt(st[3]) > BigInt(st[4]) ? BigInt(st[3]) : BigInt(st[4])) <= RACY_NS;
const defaultInv: Inv = (row) =>
  typeof row.event !== "string" || !ALWAYS_IRRELEVANT_EVENTS.has(row.event);

function statOpt(path: string, follow: boolean): fs.BigIntStats | null | undefined {
  try {
    return follow ? fs.statSync(path, BIG) : fs.lstatSync(path, BIG);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT" ? null : undefined;
  }
}
function realpathOpt(path: string): string | undefined {
  try {
    return fs.realpathSync.native(path);
  } catch {
    return undefined;
  }
}
function validPath(abs: string, dir: string, real: string): boolean {
  const ls = statOpt(abs, false);
  if (realpathOpt(dirname(abs)) !== dir || ls === undefined || (ls !== null && !ls.isFile()))
    return false;
  try {
    return !suffixesOf(real).some(
      (s) => s.startsWith(".rollup") || s === ".order" || s === ".usage.jsonl",
    );
  } catch {
    return false;
  }
}
function sameSegs(a: Rev, b: Rev, end: number, racy?: ReadonlyMap<string, ArchiveAnchor>): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < end; i++) {
    const [l, r] = [a[i], b[i]];
    if (l === undefined || r === undefined || l[0] !== r[0] || !sameStamp(l[1], r[1])) return false;
    const expected = racy?.get(r[0]);
    if (expected === undefined) continue;
    const current = r[1] === null ? undefined : anchorArchive(r[0], r[1]);
    if (
      typeof expected === "string"
        ? current !== expected
        : !Buffer.isBuffer(current) || !current.equals(expected)
    )
      return false;
  }
  return true;
}
function verifyOpenFd(fd: number, e: ActiveSnap, nowSt: Stamp, delta: bigint, inv: Inv): boolean {
  const st = fs.fstatSync(fd, BIG);
  if (!st.isFile() || !sameStamp(stampOf(st), nowSt)) return false;
  if (delta > 0n && st.nlink !== 1n) return false;
  // This runs under the reviews lock, so a long prefix is sampled, never hashed again.
  if (!prefixIntact(fd, e.read)) return false;
  if (delta === 0n) return sameStamp(stampOf(fs.fstatSync(fd, BIG)), nowSt);
  return e.read.endsRow && verifyTail(fd, e.read.len, delta, st, inv);
}
function verifyDelta(
  e: ActiveSnap,
  nowSt: Stamp,
  delta: bigint,
  maxH: bigint,
  opts?: LedgerVerifyOptions,
): boolean {
  if (delta === 0n) {
    if (!sameStamp(e.open, nowSt)) return false;
    if (!e.racy && !isRacy(nowSt, nowNs()) && e.read.len > BigInt(DEFAULT_TAIL_MAX_BYTES))
      return true;
  } else if (e.read.anchors === undefined && e.read.len > maxH) return false;
  opts?.beforeLedgerOpen?.();
  let fd: number | undefined;
  try {
    fd = fs.openSync(e.loc[2], O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    return verifyOpenFd(fd, e, nowSt, delta, opts?.invalidates ?? defaultInv);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}
function deltaBounds(
  e: ActiveSnap,
  nowSt: Stamp | null,
  defMaxH: number,
  opts?: LedgerVerifyOptions,
): [bigint, bigint] | undefined {
  if (e.open === null || nowSt === null) return undefined;
  if (!sameInode(e.open, nowSt)) return undefined;
  const [tailMax, maxH] = [
    opts?.tailMaxBytes ?? DEFAULT_TAIL_MAX_BYTES,
    opts?.maxHashBytes ?? defMaxH,
  ];
  if (!Number.isSafeInteger(tailMax) || tailMax < 0 || !Number.isSafeInteger(maxH) || maxH < 0)
    return undefined;
  const delta = BigInt(nowSt[2]) - e.read.len;
  return delta >= 0n && delta <= BigInt(tailMax) ? [delta, BigInt(maxH)] : undefined;
}
function verifyLedger(e: LedgerSnap, defMaxH: number, opts?: LedgerVerifyOptions): boolean {
  if (e.kind === "missing")
    return statOpt(e.loc[1], false) === null && realpathOpt(e.loc[2]) === e.loc[3];
  const [abs, dir, real] = e.loc;
  if (!validPath(abs, dir, real)) return false;
  const nowRev = captureLedgerRevision(real);
  if (!sameSegs(e.rev, nowRev, nowRev.length - 1, e.racyArch)) return false;
  const act = nowRev[nowRev.length - 1];
  const nowSt = act !== undefined && act[0] === real ? act[1] : undefined;
  if (nowSt === undefined || (nowSt !== null && !sameStamp(nowSt, nowSt))) return false;
  if (e.open === null && nowSt === null) return e.read.len === 0n && e.read.hash === EMPTY_SHA;
  const b = deltaBounds(e, nowSt, defMaxH, opts);
  return b !== undefined && nowSt !== null && verifyDelta(e, nowSt, b[0], b[1], opts);
}
function collectArchives(
  rev: Rev,
  maxRacy: number,
  onRacyLarge?: () => void,
): [string[], Map<string, ArchiveAnchor>] {
  const [now, archives, racyArch] = [nowNs(), [] as string[], new Map<string, ArchiveAnchor>()];
  for (let i = 0; i < rev.length - 1; i++) {
    const seg = rev[i];
    const st = seg?.[1];
    if (seg === undefined || st === undefined || st === null || !sameStamp(st, st))
      deferNow("invalid archive segment");
    archives.push(seg[0]);
    if (isRacy(st, now)) {
      if (BigInt(st[2]) > BigInt(maxRacy)) onRacyLarge?.();
      const h = anchorArchive(seg[0], st);
      if (h === undefined) deferNow("archive changed during scan");
      racyArch.set(seg[0], h);
    }
  }
  return [archives, racyArch];
}
function openActive(real: string): [number | undefined, Stamp | null] {
  let fd: number | undefined;
  try {
    fd = fs.openSync(real, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") deferNow("ledger unreadable");
    return [undefined, null];
  }
  const st = fs.fstatSync(fd, BIG);
  if (!st.isFile()) {
    fs.closeSync(fd);
    deferNow("ledger is not a plain file");
  }
  return [fd, stampOf(st)];
}
type ScanLimits = { readonly maxRacy: number; readonly maxHash: number };

/** The file as it was read, or that plus whole rows, which `verify` judges. */
function settledStamp(fd: number, open: Stamp, read: PrefixRead, limits: ScanLimits): Stamp {
  const st = fs.fstatSync(fd, BIG);
  const [end, { len, hash }] = [stampOf(st), read];
  if (!st.isFile() || st.size < len) deferNow("ledger changed");
  const grew = st.size > len;
  const settled = grew
    ? read.endsRow &&
      (read.anchors !== undefined || len <= BigInt(limits.maxHash)) &&
      wholeRowsFollow(fd, len, hash, st)
    : sameStamp(open, end);
  if (!settled) deferNow("ledger changed");
  const racySmall = !grew && len > 0n && len <= BigInt(limits.maxRacy) && isRacy(end, nowNs());
  if (racySmall && hashFd(fd, len) !== hash) deferNow("ledger rewritten during scan");
  return end;
}
/** Streams the bytes the file held when it was opened, never what a writer appends meanwhile. */
function streamActive(
  fd: number | undefined,
  open: Stamp | null,
  base: { readonly real: string; readonly archives: readonly string[] },
  fn: (v: LedgerScan) => void,
): PrefixRead {
  const hasher = createHash("sha256");
  const size = open === null ? 0n : BigInt(open[2]);
  const anchors = anchorsFor(size);
  let [len, last, drained, started] = [0n, 0x0a, fd === undefined, false];
  const readActiveChunks = function* (): Iterable<Buffer> {
    if (started) deferNow("readActiveChunks may only be iterated once");
    started = true;
    if (fd === undefined) return;
    const buf = Buffer.allocUnsafe(CHUNK);
    while (len < size) {
      const want = size - len < BigInt(CHUNK) ? Number(size - len) : CHUNK;
      const n = fs.readSync(fd, buf, 0, want, null);
      if (n <= 0) deferNow("ledger changed");
      const copy = Buffer.from(buf.subarray(0, n));
      hasher.update(copy);
      last = copy[n - 1] ?? -1;
      if (anchors !== undefined) keepAnchors(anchors, Number(size), Number(len), copy);
      len += BigInt(n);
      yield copy;
    }
    drained = true;
  };
  fn(new LedgerScan(base.real, base.archives, readActiveChunks));
  if (!drained) deferNow("ledger stream was not drained to EOF");
  return { len, hash: hasher.digest("hex"), anchors, endsRow: last === 0x0a };
}
/** The path must still name the file that was read, between unchanged archives. */
function checkLayout(
  loc: readonly [string, string, string],
  rev: Rev,
  fd: number | undefined,
  open: Stamp | null,
  read: PrefixRead,
  limits: ScanLimits,
): void {
  const settle = () =>
    fd === undefined || open === null ? null : settledStamp(fd, open, read, limits);
  const end = settle();
  const now = captureLedgerRevision(loc[2]);
  const act = now[now.length - 1]?.[1] ?? null;
  if (!validPath(...loc) || !sameOrGrown(open, act) || !sameSegs(rev, now, rev.length - 1))
    deferNow("ledger layout changed during scan");
  // Another write landed between the two looks, so the open file is judged again.
  if (!sameStamp(end, act)) settle();
}
function scanExisting(
  loc: [string, string, string],
  limits: ScanLimits,
  fn: (v: LedgerScan) => void,
  options?: LedgerScanOptions,
): LedgerSnap {
  const [abs, dir, real] = loc;
  if (!validPath(abs, dir, real)) deferNow("unsupported ledger layout");
  const [fd, open] = openActive(real);
  try {
    const rev = captureLedgerRevision(real);
    const revAct = rev[rev.length - 1];
    if (revAct === undefined || revAct[0] !== real || !sameOrGrown(open, revAct[1]))
      deferNow("ledger changed before scan");
    const [archives, racyArch] = collectArchives(rev, limits.maxRacy, options?.onRacyLargeArchive);
    const read = streamActive(fd, open, { real, archives }, fn);
    checkLayout(loc, rev, fd, open, read, limits);
    const racy = open !== null && isRacy(open, nowNs());
    return { kind: "ledger", loc, rev, open, read, racy, racyArch };
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}
function scanMissing(abs: string, fn: (v: LedgerScan) => void): LedgerSnap {
  let at = dirname(abs);
  while (dirname(at) !== at && statOpt(dirname(at), false) === null) at = dirname(at);
  const p = dirname(at);
  const pReal = statOpt(p, true)?.isDirectory() === true ? realpathOpt(p) : undefined;
  if (pReal === undefined || statOpt(at, false) !== null) deferNow("ledger ancestor invalid");
  fn(new LedgerScan(abs, [], () => []));
  if (statOpt(at, false) !== null || realpathOpt(p) !== pReal) deferNow("ledger parent appeared");
  return { kind: "missing", loc: [abs, at, p, pReal] };
}

export class LedgerRecorder {
  readonly #maxH: number;
  readonly #maxRacy: number;
  readonly #ledgers = new Map<string, LedgerSnap>();
  #closed = false;
  #scanning = false;
  /** A scan that threw, or was re-entered, leaves nothing to vouch for. */
  #poisoned = false;
  constructor(opts?: LedgerRecorderOptions) {
    this.#maxH = opts?.maxHashBytes ?? DEFAULT_JOURNAL_MAX_HASH_BYTES;
    this.#maxRacy = opts?.maxRacyArchiveHashBytes ?? DEFAULT_MAX_RACY_ARCHIVE_HASH_BYTES;
  }
  #scan(abs: string, fn: (v: LedgerScan) => void, options?: LedgerScanOptions): void {
    const bad = this.#closed || abs === "" || abs.includes("\0") || !isAbsolute(abs);
    if (bad || this.#ledgers.has(abs)) deferNow("invalid or duplicate ledger scan");
    const dir = dirname(abs);
    const dirLs = statOpt(dir, false);
    if (dirLs === undefined) deferNow("ledger parent unreadable");
    let snap: LedgerSnap;
    if (dirLs === null) snap = scanMissing(abs, fn);
    else {
      const realDir = statOpt(dir, true)?.isDirectory() === true ? realpathOpt(dir) : undefined;
      if (realDir === undefined) deferNow("ledger parent is not a directory");
      const real = join(realDir, basename(abs));
      const seen = (s: LedgerSnap) => (s.kind === "ledger" ? s.loc[2] : s.loc[0]) === real;
      if ([...this.#ledgers.values()].some(seen)) deferNow("ledger already scanned");
      const limits = { maxRacy: this.#maxRacy, maxHash: this.#maxH };
      snap = scanExisting([abs, realDir, real], limits, fn, options);
    }
    this.#ledgers.set(abs, snap);
  }
  scanLedger<T>(
    absLedgerPath: string,
    consumer: (view: LedgerScan) => T,
    options?: LedgerScanOptions,
  ): T {
    if (this.#scanning) {
      this.#poisoned = true;
      deferNow("re-entrant ledger scan");
    }
    this.#scanning = true;
    let out!: T;
    let done = false;
    try {
      this.#scan(
        absLedgerPath,
        (view) => {
          out = consumer(view);
        },
        options,
      );
      done = true;
    } finally {
      this.#scanning = false;
      if (!done) this.#poisoned = true;
    }
    return out;
  }
  verify(verifyOpts?: LedgerVerifyOptions): boolean {
    this.#closed = true;
    if (this.#poisoned || this.#scanning) return false;
    return [...this.#ledgers.values()].every((e) => verifyLedger(e, this.#maxH, verifyOpts));
  }
}

export const createLedgerRecorder = (options?: LedgerRecorderOptions): LedgerRecorder =>
  new LedgerRecorder(options);
