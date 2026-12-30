// Shared fail-closed read journal: readFile/readDir (lstat-first fast path), addCheck, ledger-scan.
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { isAbsolute } from "node:path";

import { deferNow, deferralReason } from "../shared/result.ts";
import {
  createLedgerRecorder,
  type LedgerRecorder,
  type LedgerScan,
  type LedgerScanOptions,
  type LedgerVerifyOptions,
} from "./ledger-scan.ts";

export const DEFAULT_JOURNAL_MAX_FILE_BYTES = 8 * 1024 * 1024;
export const RACY_NS = 2_000_000_000n;
const BIG = { bigint: true } as const;
const { O_NOFOLLOW, O_NONBLOCK, O_RDONLY } = fs.constants;

export type JournalFileRead =
  | { readonly kind: "absent" }
  | { readonly kind: "dangling"; readonly link: string }
  | {
      readonly kind: "file";
      readonly real: string;
      readonly bytes: Buffer;
      readonly hash: string;
      readonly symlink: boolean;
    };
export type JournalDirRead =
  | { readonly kind: "absent" }
  | { readonly kind: "dangling"; readonly link: string }
  | { readonly kind: "dir"; readonly real: string; readonly entries: readonly string[] };
export type ReadJournalOptions = {
  readonly maxFileBytes?: number;
  readonly maxHashBytes?: number;
  readonly maxRacyArchiveHashBytes?: number;
};
export type JournalVerifyOptions = LedgerVerifyOptions & {
  readonly onFileRehash?: (absPath: string) => void;
};

type MissingSnap =
  | { readonly kind: "absent"; readonly sig: "" }
  | { readonly kind: "dangling"; readonly link: string; readonly sig: string };
export type FileEntry = {
  readonly kind: "file";
  readonly real: string;
  readonly hash: string;
  readonly bytes: Buffer;
  readonly meta: readonly [ltag: string, link: string | undefined, targetTag: string];
  readonly racy: boolean;
  readonly sig: string;
};
type FileSnap = MissingSnap | FileEntry;
type DirSnap =
  | MissingSnap
  | {
      readonly kind: "dir";
      readonly real: string;
      readonly entries: readonly string[];
      readonly sig: string;
    };
type TargetHit = {
  readonly kind: "target";
  readonly ltag: string;
  readonly link: string | undefined;
  readonly st: fs.BigIntStats;
};

const nowNs = (): bigint => BigInt(Date.now()) * 1_000_000n;
const isRacy = (s: fs.BigIntStats, now: bigint): boolean =>
  now < s.ctimeNs ||
  now < s.mtimeNs ||
  now - (s.mtimeNs > s.ctimeNs ? s.mtimeNs : s.ctimeNs) < RACY_NS;
const tagOf = (s: fs.BigIntStats): string =>
  `${s.mode}:${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;

function statOpt(path: string, follow: boolean): fs.BigIntStats | null | undefined {
  try {
    return follow ? fs.statSync(path, BIG) : fs.lstatSync(path, BIG);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT" ? null : undefined;
  }
}
function strOpt(fn: () => string): string | undefined {
  try {
    return fn();
  } catch {
    return undefined;
  }
}
const realOpt = (p: string): string | undefined => strOpt(() => fs.realpathSync.native(p));
const linkOpt = (p: string): string | undefined => strOpt(() => fs.readlinkSync(p));

function confirmPost(abs: string, ltag: string, link: string | undefined, ttag: string): string {
  const [l2, real] = [statOpt(abs, false), realOpt(abs)];
  const rt = real === undefined ? undefined : statOpt(real, false);
  if (
    !l2 ||
    tagOf(l2) !== ltag ||
    (link !== undefined && linkOpt(abs) !== link) ||
    real === undefined ||
    !rt ||
    tagOf(rt) !== ttag
  )
    deferNow("path identity changed during read");
  return real;
}
function readBounded(
  abs: string,
  link: string | undefined,
  exp: fs.BigIntStats,
  maxB: number,
): [Buffer, string, fs.BigIntStats] {
  if (exp.size > BigInt(maxB)) deferNow("file exceeds journal byte limit");
  let fd: number | undefined;
  try {
    fd = fs.openSync(abs, O_RDONLY | O_NONBLOCK | (link === undefined ? O_NOFOLLOW : 0));
    const f1 = fs.fstatSync(fd, BIG);
    const ttag = tagOf(f1);
    if (!f1.isFile() || ttag !== tagOf(exp) || f1.size > BigInt(maxB))
      deferNow("file changed on open");
    const bytes = Buffer.allocUnsafe(Number(f1.size));
    for (let done = 0; done < bytes.length;) {
      const n = fs.readSync(fd, bytes, done, bytes.length - done, done);
      if (n <= 0) deferNow("file truncated during read");
      done += n;
    }
    if (
      fs.readSync(fd, Buffer.allocUnsafe(1), 0, 1, bytes.length) !== 0 ||
      tagOf(fs.fstatSync(fd, BIG)) !== ttag
    )
      deferNow("file changed during read");
    return [bytes, ttag, f1];
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}
function resolveTarget(abs: string): MissingSnap | TargetHit {
  const l1 = statOpt(abs, false);
  if (l1 === null) return { kind: "absent", sig: "" };
  if (l1 === undefined) deferNow("path unreadable");
  const ltag = tagOf(l1);
  if (!l1.isSymbolicLink()) return { kind: "target", ltag, link: undefined, st: l1 };
  const link = fs.readlinkSync(abs);
  const ts = statOpt(abs, true);
  if (ts === null) {
    const l2 = statOpt(abs, false);
    if (!l2 || tagOf(l2) !== ltag || linkOpt(abs) !== link) deferNow("symlink changed");
    return { kind: "dangling", link, sig: `${ltag}\0${link}` };
  }
  if (ts === undefined) deferNow("symlink unreadable");
  return { kind: "target", ltag, link, st: ts };
}
const CHANGED = new Set([
  "archive changed during scan",
  "file changed during read",
  "file changed on open",
  "file truncated during read",
  "invalid archive segment",
  "ledger changed",
  "ledger changed before scan",
  "ledger layout changed during scan",
  "ledger parent appeared",
  "ledger rewritten during scan",
  "ledger rotated while reading",
  "path identity changed during read",
  "review archive disappeared",
  "symlink changed",
  "the ledger changed meanwhile",
]);
export const changedWhileRead = (error: unknown): boolean =>
  CHANGED.has(deferralReason(error) ?? "");
export function rereadOnce<T>(read: () => T): T {
  try {
    return read();
  } catch (error) {
    if (!changedWhileRead(error)) throw error;
    return read();
  }
}

export const probeFile = (abs: string, maxB = DEFAULT_JOURNAL_MAX_FILE_BYTES): FileSnap =>
  rereadOnce(() => probeFileOnce(abs, maxB));
function probeFileOnce(abs: string, maxB: number): FileSnap {
  const r = resolveTarget(abs);
  if (r.kind !== "target") return r;
  if (!r.st.isFile()) deferNow("not a regular file");
  const [bytes, ttag, f1] = readBounded(abs, r.link, r.st, maxB);
  const [real, hash] = [
    confirmPost(abs, r.ltag, r.link, ttag),
    createHash("sha256").update(bytes).digest("hex"),
  ];
  const sig = `${r.ltag}\0${r.link ?? ""}\0${real}\0${ttag}\0${hash}`;
  return {
    kind: "file",
    real,
    hash,
    bytes,
    meta: [r.ltag, r.link, ttag],
    racy: isRacy(f1, nowNs()),
    sig,
  };
}
export const probeDir = (abs: string): DirSnap => rereadOnce(() => probeDirOnce(abs));
function probeDirOnce(abs: string): DirSnap {
  const r = resolveTarget(abs);
  if (r.kind !== "target") return r;
  if (!r.st.isDirectory()) deferNow("not a directory");
  const [ttag, entries] = [tagOf(r.st), fs.readdirSync(abs).sort()];
  const real = confirmPost(abs, r.ltag, r.link, ttag);
  const sig = `${r.ltag}\0${r.link ?? ""}\0${real}\0${ttag}\0${entries.join("\0")}`;
  return { kind: "dir", real, entries, sig };
}
export function fastFileMatch(abs: string, s: FileEntry): boolean {
  if (s.racy) return false;
  const [ltag, link, ttag] = s.meta;
  const l = statOpt(abs, false);
  if (!l || tagOf(l) !== ltag) return false;
  if (link === undefined) return l.isFile() && !isRacy(l, nowNs()) && realOpt(abs) === s.real;
  if (!l.isSymbolicLink() || linkOpt(abs) !== link) return false;
  const ts = statOpt(abs, true);
  if (!ts || !ts.isFile() || tagOf(ts) !== ttag || isRacy(ts, nowNs())) return false;
  const real = realOpt(abs);
  const rt = real === undefined ? undefined : statOpt(real, false);
  return real === s.real && rt !== null && rt !== undefined && tagOf(rt) === ttag;
}
function verifyFile(abs: string, s: FileSnap, maxB: number, onRehash?: (p: string) => void) {
  if (s.kind !== "file") {
    const r = resolveTarget(abs);
    return r.kind === s.kind && r.sig === s.sig;
  }
  if (fastFileMatch(abs, s)) return true;
  onRehash?.(abs);
  const n = probeFile(abs, maxB);
  return n.kind === "file" && n.sig === s.sig;
}

// Syscall errors (EACCES, a mid-read unlink) defer like every other doubt.
function deferProbe(err: unknown): never {
  if (deferralReason(err) !== undefined) throw err;
  return deferNow("path unreadable");
}

export class ReadJournal {
  readonly #maxFile: number;
  readonly #ledgers: LedgerRecorder;
  readonly #files = new Map<string, FileSnap>();
  readonly #dirs = new Map<string, DirSnap>();
  readonly #dirChecks = new Map<string, () => boolean>();
  readonly #checks: (() => boolean)[] = [];
  #writeDeferred = false;
  #closed = false;
  #poisoned = false;

  constructor(opts?: ReadJournalOptions) {
    this.#maxFile = opts?.maxFileBytes ?? DEFAULT_JOURNAL_MAX_FILE_BYTES;
    this.#ledgers = createLedgerRecorder({ ...opts });
  }
  #guardPath(p: string): void {
    // lstat follows a symlink before a trailing "/", "." or "..".
    const leaf = p.slice(p.lastIndexOf("/") + 1);
    const followed = p !== "/" && (leaf === "" || leaf === "." || leaf === "..");
    if (this.#closed || p.includes("\0") || !isAbsolute(p) || followed) {
      this.#poisoned = true;
      deferNow("invalid or closed journal");
    }
  }
  readFile(abs: string): JournalFileRead {
    this.#guardPath(abs);
    let s = this.#files.get(abs);
    if (s === undefined) {
      try {
        s = probeFile(abs, this.#maxFile);
      } catch (err) {
        this.#poisoned = true;
        deferProbe(err);
      }
      this.#files.set(abs, s);
    }
    if (s.kind === "file")
      return {
        kind: "file",
        real: s.real,
        bytes: Buffer.from(s.bytes),
        hash: s.hash,
        symlink: s.meta[1] !== undefined,
      };
    return s.kind === "dangling" ? { kind: "dangling", link: s.link } : { kind: "absent" };
  }
  readDir(abs: string): JournalDirRead {
    this.#guardPath(abs);
    let s = this.#dirs.get(abs);
    if (s === undefined) {
      try {
        s = probeDir(abs);
      } catch (err) {
        this.#poisoned = true;
        deferProbe(err);
      }
      this.#dirs.set(abs, s);
    }
    if (s.kind === "dir") return { kind: "dir", real: s.real, entries: [...s.entries] };
    return s.kind === "dangling" ? { kind: "dangling", link: s.link } : { kind: "absent" };
  }
  scanLedger<T>(
    absLedgerPath: string,
    consumer: (view: LedgerScan) => T,
    options?: LedgerScanOptions,
  ): T {
    this.#guardPath(absLedgerPath);
    return this.#ledgers.scanLedger(absLedgerPath, consumer, options);
  }
  addCheck(check: () => boolean): void {
    if (this.#closed) {
      this.#poisoned = true;
      deferNow("read journal already verified");
    }
    this.#checks.push(check);
  }
  addDirCheck(abs: string, check: () => boolean): void {
    this.#guardPath(abs);
    this.#dirChecks.set(abs, check);
  }
  /** Marks this journal read-only: write-path `verify()` fails closed, while
   * `verifySnapshot()` still checks real file, directory, check, and ledger freshness. */
  deferWrites(): void {
    if (this.#closed) {
      this.#poisoned = true;
      deferNow("read journal already verified");
    }
    this.#writeDeferred = true;
  }
  /** Early exits can depend on one directory before the ledger is admissible.
   * Recheck its listing and captured files without closing the write journal. */
  directoryUnchanged(abs: string): boolean {
    try {
      const snap = this.#dirs.get(abs);
      if (snap === undefined) return this.#dirChecks.get(abs)?.() ?? false;
      for (const [path, file] of Array.from(this.#files))
        if (path.startsWith(abs + "/") && !verifyFile(path, file, this.#maxFile)) return false;
      const current = probeDir(abs);
      return current.kind === snap.kind && current.sig === snap.sig;
    } catch {
      return false;
    }
  }
  /** Verifies recorded file, directory, check, and ledger freshness without failing on
   * `deferWrites()` sentinels. For read-only cap holds under `.reviews.lock.sqlite`. */
  verifySnapshot(options?: JournalVerifyOptions): boolean {
    this.#closed = true;
    if (this.#poisoned) return false;
    const { onFileRehash, ...ledgerOptions } = options ?? {};
    try {
      for (const [p, s] of Array.from(this.#files))
        if (!verifyFile(p, s, this.#maxFile, onFileRehash)) return false;
      for (const [p, s] of Array.from(this.#dirs)) {
        const n = probeDir(p);
        if (s.kind !== n.kind || s.sig !== n.sig) return false;
      }
      for (const fn of this.#checks) if (!fn()) return false;
    } catch {
      return false;
    }
    return this.#ledgers.verify(ledgerOptions);
  }
  verify(options?: JournalVerifyOptions): boolean {
    if (this.#writeDeferred) {
      this.#closed = true;
      return false;
    }
    return this.verifySnapshot(options);
  }
}

export const createReadJournal = (opts?: ReadJournalOptions): ReadJournal => new ReadJournal(opts);
