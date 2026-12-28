// Single-fd streaming ledger scanner and single-open fail-closed verifier (PR-J1, Part of #618).
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";

import { suffixesOf } from "../ledger/reader.ts";
import { deferNow } from "../shared/result.ts";
import {
  ALWAYS_IRRELEVANT_EVENTS,
  captureLedgerRevision,
  DEFAULT_TAIL_MAX_BYTES,
  parseDeltaRows,
  sameStamp,
  type LedgerRevision as Rev,
  type SegmentStamp as Stamp,
  type TailInvalidates as Inv,
} from "./tail-guard.ts";

export const DEFAULT_JOURNAL_MAX_HASH_BYTES = 32 * 1024 * 1024;
export const DEFAULT_MAX_RACY_ARCHIVE_HASH_BYTES = 4 * 1024 * 1024;
const [CHUNK, RACY_NS] = [64 * 1024, 2_000_000_000n];
const EMPTY_SHA = createHash("sha256").digest("hex");
const BIG: { readonly bigint: true } = { bigint: true };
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
  /** Called when a racy archive exceeds `maxRacyArchiveHashBytes`; hashes it instead of throwing. */
  readonly onRacyLargeArchive?: () => void;
};
export type LedgerVerifyOptions = {
  readonly invalidates?: Inv;
  readonly tailMaxBytes?: number;
  readonly maxHashBytes?: number;
  readonly beforeLedgerOpen?: () => void;
};

type ActiveSnap = {
  readonly kind: "ledger";
  readonly loc: readonly [abs: string, dir: string, real: string];
  readonly rev: Rev;
  readonly open: Stamp | null;
  readonly len: bigint;
  readonly hash: string;
  readonly racy: boolean;
  readonly racyArch: ReadonlyMap<string, string>;
};
type LedgerSnap =
  | {
      readonly kind: "missing";
      readonly loc: readonly [real: string, at: string, p: string, pReal: string];
    }
  | ActiveSnap;
type VOpts = LedgerVerifyOptions;

const nowNs = (): bigint => BigInt(Date.now()) * 1_000_000n;
const isRacy = (st: Stamp, now: bigint): boolean =>
  now - (BigInt(st[3]) > BigInt(st[4]) ? BigInt(st[3]) : BigInt(st[4])) <= RACY_NS;
const stampOf = (s: fs.BigIntStats): Stamp => [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs];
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
function hashFd(fd: number, len: bigint): [string, boolean] | undefined {
  const [h, buf] = [createHash("sha256"), Buffer.allocUnsafe(CHUNK)];
  let [pos, last] = [0n, -1];
  while (pos < len) {
    const want = len - pos < BigInt(CHUNK) ? Number(len - pos) : CHUNK;
    const n = fs.readSync(fd, buf, 0, want, Number(pos));
    if (n <= 0) return undefined;
    h.update(buf.subarray(0, n));
    last = buf[n - 1] ?? -1;
    pos += BigInt(n);
  }
  return [h.digest("hex"), last === 0x0a];
}
function hashArchive(path: string, exp: Stamp): string | undefined {
  let fd: number | undefined;
  try {
    fd = fs.openSync(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    const st = fs.fstatSync(fd, BIG);
    const res = st.isFile() && sameStamp(stampOf(st), exp) ? hashFd(fd, st.size) : undefined;
    return res !== undefined && sameStamp(stampOf(fs.fstatSync(fd, BIG)), exp) ? res[0] : undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}
function sameSegs(a: Rev, b: Rev, end: number, racy?: ReadonlyMap<string, string>): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < end; i++) {
    const [l, r] = [a[i], b[i]];
    if (l === undefined || r === undefined || l[0] !== r[0] || !sameStamp(l[1], r[1])) return false;
    const rh = racy?.get(r[0]);
    const rSt = r[1];
    if (rh !== undefined && (rSt === null || hashArchive(r[0], rSt) !== rh)) return false;
  }
  return true;
}
function verifyTail(fd: number, off: bigint, delta: bigint, st: fs.BigIntStats, inv: Inv): boolean {
  const chunk = Buffer.allocUnsafe(Number(delta));
  for (let done = 0; done < chunk.length;) {
    const n = fs.readSync(fd, chunk, done, chunk.length - done, Number(off) + done);
    if (n <= 0) return false;
    done += n;
  }
  const st2 = fs.fstatSync(fd, BIG);
  if (st2.size !== st.size || st2.mtimeNs !== st.mtimeNs || st2.ctimeNs !== st.ctimeNs)
    return false;
  const rows = parseDeltaRows(chunk);
  return rows !== null && !rows.some((row) => inv(row));
}
function verifyOpenFd(fd: number, e: ActiveSnap, nowSt: Stamp, delta: bigint, inv: Inv): boolean {
  const st = fs.fstatSync(fd, BIG);
  if (!st.isFile() || st.dev !== BigInt(nowSt[0]) || st.ino !== BigInt(nowSt[1])) return false;
  if (delta === 0n ? !sameStamp(stampOf(st), nowSt) : st.size !== BigInt(nowSt[2])) return false;
  const pre = hashFd(fd, e.len);
  if (pre === undefined || pre[0] !== e.hash) return false;
  if (delta === 0n) return sameStamp(stampOf(fs.fstatSync(fd, BIG)), nowSt);
  return (e.len === 0n || pre[1]) && verifyTail(fd, e.len, delta, st, inv);
}
function verifyDelta(
  e: ActiveSnap,
  nowSt: Stamp,
  delta: bigint,
  maxH: bigint,
  opts?: VOpts,
): boolean {
  if (delta === 0n) {
    if (!sameStamp(e.open, nowSt)) return false;
    if (!e.racy && !isRacy(nowSt, nowNs()) && e.len > BigInt(DEFAULT_TAIL_MAX_BYTES)) return true;
  } else if (e.len > maxH) return false;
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
  opts?: VOpts,
): [bigint, bigint] | undefined {
  if (e.open === null || nowSt === null) return undefined;
  if (BigInt(nowSt[0]) !== BigInt(e.open[0]) || BigInt(nowSt[1]) !== BigInt(e.open[1]))
    return undefined;
  const [tailMax, maxH] = [
    opts?.tailMaxBytes ?? DEFAULT_TAIL_MAX_BYTES,
    opts?.maxHashBytes ?? defMaxH,
  ];
  if (!Number.isSafeInteger(tailMax) || tailMax < 0 || !Number.isSafeInteger(maxH) || maxH < 0)
    return undefined;
  const delta = BigInt(nowSt[2]) - e.len;
  return delta >= 0n && delta <= BigInt(tailMax) ? [delta, BigInt(maxH)] : undefined;
}
function verifyLedger(e: LedgerSnap, defMaxH: number, opts?: VOpts): boolean {
  if (e.kind === "missing")
    return statOpt(e.loc[1], false) === null && realpathOpt(e.loc[2]) === e.loc[3];
  const [abs, dir, real] = e.loc;
  if (!validPath(abs, dir, real)) return false;
  const nowRev = captureLedgerRevision(real);
  if (!sameSegs(e.rev, nowRev, nowRev.length - 1, e.racyArch)) return false;
  const act = nowRev[nowRev.length - 1];
  const nowSt = act !== undefined && act[0] === real ? act[1] : undefined;
  if (nowSt === undefined || (nowSt !== null && !sameStamp(nowSt, nowSt))) return false;
  if (e.open === null && nowSt === null) return e.len === 0n && e.hash === EMPTY_SHA;
  const b = deltaBounds(e, nowSt, defMaxH, opts);
  return b !== undefined && nowSt !== null && verifyDelta(e, nowSt, b[0], b[1], opts);
}
function collectArchives(
  rev: Rev,
  maxRacy: number,
  onRacyLarge?: () => void,
): [string[], Map<string, string>] {
  const [now, archives, racyArch] = [nowNs(), [] as string[], new Map<string, string>()];
  for (let i = 0; i < rev.length - 1; i++) {
    const seg = rev[i];
    const st = seg?.[1];
    if (seg === undefined || st === undefined || st === null || !sameStamp(st, st))
      deferNow("invalid archive segment");
    archives.push(seg[0]);
    if (isRacy(st, now)) {
      if (BigInt(st[2]) > BigInt(maxRacy)) {
        if (onRacyLarge === undefined) deferNow("racy large archive needs Python");
        onRacyLarge();
      }
      const h = hashArchive(seg[0], st);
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
function streamActive(
  fd: number | undefined,
  open: Stamp | null,
  base: { readonly real: string; readonly archives: readonly string[]; readonly maxRacy: number },
  fn: (v: LedgerScan) => void,
): [bigint, string] {
  const hasher = createHash("sha256");
  let [len, drained, started] = [0n, fd === undefined, false];
  const readActiveChunks = function* (): Iterable<Buffer> {
    if (started) deferNow("readActiveChunks may only be iterated once");
    started = true;
    if (fd === undefined) return;
    const buf = Buffer.allocUnsafe(CHUNK);
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      const copy = Buffer.from(buf.subarray(0, n));
      hasher.update(copy);
      len += BigInt(n);
      yield copy;
    }
    drained = true;
  };
  fn(new LedgerScan(base.real, base.archives, readActiveChunks));
  if (!drained) deferNow("ledger stream was not drained to EOF");
  const hash = hasher.digest("hex");
  if (fd !== undefined) {
    const endSt = fs.fstatSync(fd, BIG);
    const end = stampOf(endSt);
    if (!endSt.isFile() || endSt.size !== len || !sameStamp(open, end)) deferNow("ledger changed");
    const racySmall = len > 0n && len <= BigInt(base.maxRacy) && isRacy(end, nowNs());
    if (racySmall && hashFd(fd, len)?.[0] !== hash) deferNow("ledger rewritten during scan");
  }
  return [len, hash];
}
function scanExisting(
  loc: [string, string, string],
  maxRacy: number,
  fn: (v: LedgerScan) => void,
  options?: LedgerScanOptions,
): LedgerSnap {
  const [abs, dir, real] = loc;
  if (!validPath(abs, dir, real)) deferNow("unsupported ledger layout");
  const [fd, open] = openActive(real);
  try {
    const rev = captureLedgerRevision(real);
    const revAct = rev[rev.length - 1];
    if (revAct === undefined || revAct[0] !== real || !sameStamp(open, revAct[1]))
      deferNow("ledger changed before scan");
    const [archives, racyArch] = collectArchives(rev, maxRacy, options?.onRacyLargeArchive);
    const [len, hash] = streamActive(fd, open, { real, archives, maxRacy }, fn);
    if (!validPath(abs, dir, real) || !sameSegs(rev, captureLedgerRevision(real), rev.length))
      deferNow("ledger layout changed during scan");
    const racy = open !== null && isRacy(open, nowNs());
    return { kind: "ledger", loc, rev, open, len, hash, racy, racyArch };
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
      snap = scanExisting([abs, realDir, real], this.#maxRacy, fn, options);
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
  verify(verifyOpts?: VOpts): boolean {
    this.#closed = true;
    if (this.#poisoned || this.#scanning) return false;
    return [...this.#ledgers.values()].every((e) => verifyLedger(e, this.#maxH, verifyOpts));
  }
}

export const createLedgerRecorder = (options?: LedgerRecorderOptions): LedgerRecorder =>
  new LedgerRecorder(options);
