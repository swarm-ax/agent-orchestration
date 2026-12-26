// Fail-closed read journal shared by lock-minimized commands (E3, Part of #618).
// Every pre-lock read (files, dir listings, git queries, ledger state) goes through one journal
// and is revalidated once under the reviews lock; any unrecordable read defers.
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { basename, dirname, join } from "node:path";

import {
  GIT_SPAWN_CODE,
  GIT_TIMEOUT_CODE,
  gitEnv,
  runGit,
  spawnTextExec,
  type Exec,
  type GitResult,
} from "../../core/entry.ts";
import { parseEntryLine } from "../../host/ledger.ts";
import { suffixesOf } from "../ledger/reader.ts";
import { deferNow } from "../shared/result.ts";
import {
  ALWAYS_IRRELEVANT_EVENTS,
  captureLedgerRevision,
  DEFAULT_TAIL_MAX_BYTES,
  unaffectedTail,
  type LedgerRevision,
  type SegmentStamp,
  type TailInvalidates,
} from "./tail-guard.ts";

export const DEFAULT_JOURNAL_MAX_FILE_BYTES = 8 * 1024 * 1024;
export const DEFAULT_JOURNAL_MAX_LEDGER_BYTES = 64 * 1024 * 1024;
const [HASH_CHUNK, RACY_NS] = [64 * 1024, 2_000_000_000n];
const EMPTY_SHA = createHash("sha256").digest("hex");
const { O_NOFOLLOW, O_NONBLOCK, O_RDONLY } = fs.constants;
const BIG = { bigint: true, throwIfNoEntry: false } as const;
type EnvMap = Readonly<Record<string, string | undefined>>;
type Tag = readonly [bigint, bigint, bigint, bigint, bigint, bigint];
type Fail = (reason: string) => never;
type Missing = { readonly kind: "absent" } | { readonly kind: "dangling"; readonly link: string };
export type JournalWhere = { readonly cwd: string; readonly env: EnvMap };
export type JournalFileRead =
  | Missing
  | {
      readonly kind: "file";
      readonly bytes: Buffer;
      readonly real: string;
      readonly hash: string;
      readonly link?: string | undefined;
    };
export type JournalDirRead =
  | Missing
  | {
      readonly kind: "dir";
      readonly entries: readonly string[];
      readonly real: string;
      readonly link?: string | undefined;
    };
export type JournalLedgerPrecomputed = {
  readonly real: string;
  readonly revision: LedgerRevision;
  readonly prefixHash: string;
};
export type JournalLedgerSnap = {
  readonly ledger: string;
  readonly real: string;
  readonly revision: LedgerRevision;
  readonly prefixHash: string;
  readonly activeSize: bigint;
  readonly missingParent: boolean;
};
export type JournalLedgerRead = JournalLedgerSnap & { readonly activeBytes: Buffer };
export type ReadJournalOptions = {
  readonly defer?: Fail;
  readonly maxFileBytes?: number;
  readonly maxLedgerBytes?: number;
  readonly exec?: Exec;
};
export type JournalVerifyOptions = {
  readonly invalidates?: TailInvalidates;
  readonly tailMaxBytes?: number;
};
export interface ReadJournal {
  readFile(path: string): JournalFileRead;
  readDir(path: string): JournalDirRead;
  git(where: JournalWhere, argv: readonly string[]): GitResult;
  readLedger(ledgerPath: string): JournalLedgerRead;
  recordLedger(ledgerPath: string, precomputed?: JournalLedgerPrecomputed): JournalLedgerSnap;
  verify(options?: JournalVerifyOptions): boolean;
}
type Tagged<T> = readonly [T, Tag | undefined];
type Node = Tagged<JournalFileRead | JournalDirRead>;
type GitRec = readonly [string, string, EnvMap, readonly string[], GitResult];
type LedgerRec = readonly [JournalLedgerSnap, string, boolean, boolean, Buffer | undefined];
type LinkProbe =
  | { kind: "absent" }
  | { kind: "dangling"; link: string; ltag: Tag }
  | { kind: "target"; st: fs.BigIntStats; link: string | undefined; ltag: Tag };
type Pre = JournalLedgerPrecomputed;
type OptPre = Pre | undefined;
type LSnap = JournalLedgerSnap;
type LRead = JournalLedgerRead;
type GRes = GitResult;
type DiskRes = readonly [string, Buffer | undefined];
type GitCtx = { exec: Exec; cache: Map<string, GitRec>; fail: Fail };
type LedgerCtx = { cache: Map<string, LedgerRec>; maxBytes: number; fail: Fail };
function tryOpt<T>(fn: () => T): T | undefined {
  try {
    return fn();
  } catch {
    return undefined;
  }
}
const tagOf = (s: fs.BigIntStats): Tag => [s.mode, s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs];
const sameTag = (a: Tag | undefined, b: Tag | undefined) =>
  a === undefined ? b === undefined : b !== undefined && a.every((v, i) => v === b[i]);
const badPath = (p: string) => p === "" || p.includes("\0");
const defaultInv: TailInvalidates = (r) =>
  typeof r.event !== "string" || !ALWAYS_IRRELEVANT_EVENTS.has(r.event);
const cmp = ([a]: [string, string], [b]: [string, string]) => (a < b ? -1 : a > b ? 1 : 0);
const sameBytes = (a: Uint8Array, b: Uint8Array) =>
  a.length === b.length && a.every((v, i) => v === b[i]);
const isRacy = (ct: bigint, now = BigInt(Date.now()) * 1_000_000n) =>
  now < ct || now - ct < RACY_NS;
const stampFor = (rev: LedgerRevision, real: string) => rev.find(([n]) => n === real)?.[1];
const realOf = (p: string) => tryOpt(() => fs.realpathSync.native(p));
const sha256 = (buf: Buffer) => createHash("sha256").update(buf).digest("hex");
const isSide = (s: string) => s.startsWith(".rollup") || s === ".order" || s === ".usage.jsonl";
const plainLayout = (real: string) => tryOpt(() => !suffixesOf(real).some(isSide)) === true;
const bigVal = (v: bigint | number) =>
  typeof v === "bigint" ? v : Number.isSafeInteger(v) ? BigInt(v) : undefined;
const sameStamp = (a: SegmentStamp | null, b: SegmentStamp | null): boolean =>
  a === null || b === null
    ? a === b
    : a.every((v, i) => bigVal(v) !== undefined && bigVal(v) === bigVal(b[i] ?? -1));
const sameRev = (a: LedgerRevision, b: LedgerRevision): boolean =>
  a.length === b.length &&
  a.every(([n, s], i) => b[i] !== undefined && n === b[i][0] && sameStamp(s, b[i][1]));
const cloneGit = (r: GRes): GRes => ({ ...r, stdoutBytes: new Uint8Array(r.stdoutBytes) });
const cloneLedger = (s: LSnap, b: Buffer): LRead => ({ ...s, activeBytes: Buffer.from(b) });
function hashFdOpt(fd: number, len: number): string | undefined {
  if (!Number.isSafeInteger(len) || len < 0) return undefined;
  if (len === 0) return EMPTY_SHA;
  const [hash, buf] = [createHash("sha256"), Buffer.allocUnsafe(Math.min(len, HASH_CHUNK))];
  for (let pos = 0; pos < len;) {
    const n = fs.readSync(fd, buf, 0, Math.min(buf.length, len - pos), pos);
    if (n <= 0) return undefined;
    hash.update(buf.subarray(0, n));
    pos += n;
  }
  return hash.digest("hex");
}
/** Hashes `[0, byteLength)` of an open ledger file descriptor; defers on short read. */
export const hashLedgerPrefix = (fd: number, byteLength: number): string =>
  hashFdOpt(fd, byteLength) ?? deferNow("ledger prefix cannot be hashed");
function probeLink(path: string): LinkProbe | undefined {
  if (badPath(path)) return undefined;
  return tryOpt(() => {
    const lst = fs.lstatSync(path, BIG);
    if (lst === undefined) return { kind: "absent" };
    const ltag = tagOf(lst);
    if (!lst.isSymbolicLink()) return { kind: "target", st: lst, link: undefined, ltag };
    const [link, st] = [fs.readlinkSync(path), fs.statSync(path, BIG)];
    return st === undefined ? { kind: "dangling", link, ltag } : { kind: "target", st, link, ltag };
  });
}
function readBoundedFd(fd: number, max: number): Buffer | undefined {
  const chunks: Buffer[] = [];
  for (let total = 0; ;) {
    const chunk = Buffer.allocUnsafe(Math.min(HASH_CHUNK, max - total + 1));
    const n = fs.readSync(fd, chunk, 0, chunk.length, null);
    if (n === 0) return Buffer.concat(chunks, total);
    if ((total += n) > max) return undefined;
    chunks.push(n === chunk.length ? chunk : chunk.subarray(0, n));
  }
}
const miss = (p: Exclude<LinkProbe, { kind: "target" }>): Tagged<Missing> =>
  p.kind === "absent"
    ? [{ kind: "absent" }, undefined]
    : [{ kind: "dangling", link: p.link }, p.ltag];
function probeFile(path: string, max: number): Tagged<JournalFileRead> | undefined {
  const p = probeLink(path);
  if (p === undefined || p.kind !== "target") return p === undefined ? undefined : miss(p);
  if (!p.st.isFile()) return undefined;
  const fl = O_RDONLY | O_NONBLOCK | (p.link === undefined ? O_NOFOLLOW : 0);
  const fd = tryOpt(() => fs.openSync(path, fl));
  if (fd === undefined) return undefined;
  try {
    const f = fs.fstatSync(fd, { bigint: true });
    const bytes =
      f.isFile() && f.dev === p.st.dev && f.ino === p.st.ino ? readBoundedFd(fd, max) : undefined;
    if (bytes === undefined) return undefined;
    const [real, hash] = [fs.realpathSync.native(path), sha256(bytes)];
    return [{ kind: "file", bytes, real, hash, link: p.link }, p.ltag];
  } catch {
    return undefined;
  } finally {
    fs.closeSync(fd);
  }
}
function probeDir(path: string): Tagged<JournalDirRead> | undefined {
  const p = probeLink(path);
  if (p === undefined || p.kind !== "target") return p === undefined ? undefined : miss(p);
  if (!p.st.isDirectory()) return undefined;
  return tryOpt(() => {
    const [entries, real] = [fs.readdirSync(path).sort(), fs.realpathSync.native(path)];
    return [{ kind: "dir", entries, real, link: p.link }, p.ltag];
  });
}
function sameNode([a, ta]: Node, [b, tb]: Node): boolean {
  if (a.kind !== b.kind || !sameTag(ta, tb)) return false;
  if (a.kind === "absent") return true;
  if (a.kind === "dangling" && b.kind === "dangling") return a.link === b.link;
  if (a.kind === "file" && b.kind === "file")
    return a.link === b.link && a.real === b.real && a.hash === b.hash;
  if (a.kind !== "dir" || b.kind !== "dir" || a.link !== b.link || a.real !== b.real) return false;
  return a.entries.length === b.entries.length && a.entries.every((n, i) => n === b.entries[i]);
}
const sameLedger = (ledger: string, real: string) =>
  tryOpt(() => {
    if (join(fs.realpathSync.native(dirname(ledger)), basename(ledger)) !== real) return false;
    const lst = fs.lstatSync(ledger, BIG);
    return lst === undefined || (!lst.isSymbolicLink() && lst.isFile() && realOf(ledger) === real);
  }) === true;
function withActive<T>(real: string, st: SegmentStamp, fn: (fd: number) => T): T | undefined {
  const fd = tryOpt(() => fs.openSync(real, O_RDONLY | O_NOFOLLOW | O_NONBLOCK));
  if (fd === undefined) return undefined;
  try {
    const f = fs.fstatSync(fd, { bigint: true });
    const ok = f.isFile() && f.dev === BigInt(st[0]) && f.ino === BigInt(st[1]);
    return ok && f.size === BigInt(st[2]) ? fn(fd) : undefined;
  } catch {
    return undefined;
  } finally {
    fs.closeSync(fd);
  }
}
function verifyTail(fd: number, offset: number, delta: number): boolean {
  const buf = Buffer.allocUnsafe(delta);
  for (let done = 0; done < delta;) {
    const n = fs.readSync(fd, buf, done, delta - done, offset + done);
    if (n <= 0) return false;
    done += n;
  }
  const parse = () => {
    for (const l of buf.toString("utf8").slice(0, -1).split("\n")) parseEntryLine(l, true);
    return true;
  };
  return buf[buf.length - 1] === 0x0a && tryOpt(parse) === true;
}
function verifyLedger(rec: LedgerRec, inv: TailInvalidates, max: number): boolean {
  const [s, parent, bound, racy] = rec;
  if (s.missingParent) return tryOpt(() => fs.lstatSync(parent, BIG) === undefined) === true;
  if (!sameLedger(s.ledger, s.real) || !plainLayout(s.real)) return false;
  const rev = captureLedgerRevision(s.real);
  if (!unaffectedTail(s.revision, rev, s.real, inv, { maxBytes: max })) return false;
  const st = stampFor(rev, s.real);
  if (st === undefined) return false;
  if (st === null) return s.activeSize === 0n;
  const [size, delta] = [BigInt(st[2]), BigInt(st[2]) - s.activeSize];
  if (delta < 0n || delta > BigInt(max) || size > BigInt(Number.MAX_SAFE_INTEGER)) return false;
  const small = s.activeSize <= BigInt(DEFAULT_TAIL_MAX_BYTES);
  const needPre = s.activeSize > 0n && (delta > 0n || small || !bound || racy);
  if (!needPre && delta === 0n) return true;
  const check = (fd: number) =>
    (!needPre || hashFdOpt(fd, Number(s.activeSize)) === s.prefixHash) &&
    (delta === 0n || verifyTail(fd, Number(s.activeSize), Number(delta)));
  return withActive(s.real, st, check) === true;
}
function resolveLedger(ledger: string, fail: Fail): string | undefined {
  const [dir, p] = [dirname(ledger), probeLink(dirname(ledger))];
  if (p === undefined || p.kind === "dangling") return fail("ledger folder cannot be examined");
  if (p.kind === "absent") return undefined;
  if (!p.st.isDirectory()) return fail("ledger folder is not a directory");
  return join(realOf(dir) ?? fail("ledger folder cannot be resolved"), basename(ledger));
}
function diskRead(real: string, st: SegmentStamp | null, want: boolean, ctx: LedgerCtx): DiskRes {
  const f: Fail = ctx.fail;
  if (st === null) return [EMPTY_SHA, want ? Buffer.alloc(0) : undefined];
  const [size, lim] = [BigInt(st[2]), BigInt(want ? ctx.maxBytes : Number.MAX_SAFE_INTEGER)];
  if (size > lim) return f("ledger too large to journal");
  const n = Number(size);
  if (!want) return [withActive(real, st, (fd) => hashFdOpt(fd, n)) ?? f("unreadable"), undefined];
  const b = withActive(real, st, (fd) => readBoundedFd(fd, n)) ?? f("ledger unreadable");
  return b.length === n ? [sha256(b), b] : f("ledger changed while reading");
}
function captureLedger(ledger: string, pre: OptPre, want: boolean, ctx: LedgerCtx): LedgerRec {
  const fail: Fail = ctx.fail;
  if (badPath(ledger)) return fail("ledger path cannot be recorded");
  const [parent, real] = [dirname(ledger), resolveLedger(ledger, fail)];
  let [revision, prefixHash]: [LedgerRevision, string] = [[], EMPTY_SHA];
  let [activeSize, bound, racy] = [0n, pre === undefined, false];
  let bytes: Buffer | undefined = want ? Buffer.alloc(0) : undefined;
  if (real === undefined) {
    if (pre !== undefined) return fail("ledger folder missing for precomputed snapshot");
  } else {
    if (!sameLedger(ledger, real) || !plainLayout(real)) return fail("ledger layout needs Python");
    if (pre !== undefined && pre.real !== real) return fail("precomputed ledger path mismatch");
    revision = pre === undefined ? captureLedgerRevision(real) : pre.revision;
    const st = stampFor(revision, real);
    if (st === undefined) return fail("ledger revision missing active segment");
    if (st !== null) [activeSize, racy] = [BigInt(st[2]), isRacy(BigInt(st[4]))];
    if (pre !== undefined) {
      if (st === null && pre.prefixHash !== EMPTY_SHA) return fail("precomputed prefix mismatch");
      [prefixHash, racy] = [pre.prefixHash, true];
    } else {
      [prefixHash, bytes] = diskRead(real, st, want, ctx);
      if (!sameRev(revision, captureLedgerRevision(real))) return fail("ledger changed");
    }
  }
  const snap: LSnap = {
    ledger,
    real: real ?? ledger,
    revision,
    prefixHash,
    activeSize,
    missingParent: real === undefined,
  };
  const rec: LedgerRec = [snap, parent, bound, racy, bytes];
  return (ctx.cache.set(ledger, rec), rec);
}
function recordLedgerRec(ledger: string, pre: OptPre, ctx: LedgerCtx): LSnap {
  const c = ctx.cache.get(ledger);
  if (c === undefined) return captureLedger(ledger, pre, false, ctx)[0];
  if (pre !== undefined) {
    const ok = !c[0].missingParent && c[0].real === pre.real && c[0].prefixHash === pre.prefixHash;
    if (!ok || !sameRev(c[0].revision, pre.revision)) return ctx.fail("conflicting ledger");
  }
  return c[0];
}
function readLedgerRec(ledger: string, ctx: LedgerCtx): LRead {
  const c = ctx.cache.get(ledger);
  if (c !== undefined) return c[4] === undefined ? ctx.fail("no bytes") : cloneLedger(c[0], c[4]);
  const r = captureLedger(ledger, undefined, true, ctx);
  return cloneLedger(r[0], r[4] ?? Buffer.alloc(0));
}
function verifyGit([cwd, cwdReal, env, argv, prev]: GitRec, exec: Exec): boolean {
  if (realOf(cwd) !== cwdReal) return false;
  const c = runGit(exec, argv, { cwd, env });
  const eq = c.code === prev.code && c.stdout === prev.stdout && c.stderr === prev.stderr;
  return eq && c.text === prev.text && sameBytes(c.stdoutBytes, prev.stdoutBytes);
}
function recordGit(w: JournalWhere, argv: readonly string[], ctx: GitCtx): GitResult {
  const fail: Fail = ctx.fail;
  if (badPath(w.cwd) || argv.some((a) => a.includes("\0"))) fail("git query cannot be recorded");
  const kept = gitEnv(w.env);
  if (Object.keys(w.env).some((n) => n.startsWith("GIT_") && !(n in kept)))
    fail("GIT_* variables need Python");
  const cwdReal = realOf(w.cwd) ?? fail("git working directory cannot be resolved");
  const key = JSON.stringify([w.cwd, argv, Object.entries(kept).sort(cmp)]);
  const cached = ctx.cache.get(key);
  if (cached !== undefined) return cloneGit(cached[4]);
  const res = runGit(ctx.exec, argv, { cwd: w.cwd, env: w.env });
  if (res.code === GIT_TIMEOUT_CODE || res.code === GIT_SPAWN_CODE) fail("git query failed");
  ctx.cache.set(key, [w.cwd, cwdReal, Object.fromEntries(Object.entries(w.env)), [...argv], res]);
  return cloneGit(res);
}
const okNode = (a: Node | undefined, b: Node) => a !== undefined && sameNode(b, a);
/** Creates a fail-closed read journal for one pre-lock pass and its under-lock verification. */
export function createReadJournal(options?: ReadJournalOptions): ReadJournal {
  const fail: Fail = options?.defer ?? deferNow;
  const maxFile = options?.maxFileBytes ?? DEFAULT_JOURNAL_MAX_FILE_BYTES;
  const maxLedger = options?.maxLedgerBytes ?? DEFAULT_JOURNAL_MAX_LEDGER_BYTES;
  const exec = options?.exec ?? spawnTextExec;
  const files = new Map<string, Tagged<JournalFileRead>>();
  const dirs = new Map<string, Tagged<JournalDirRead>>();
  const gitCtx: GitCtx = { exec, cache: new Map<string, GitRec>(), fail };
  const ledgerCtx: LedgerCtx = { cache: new Map<string, LedgerRec>(), maxBytes: maxLedger, fail };
  let closed = false;
  const open = () => (closed ? fail("read journal already verified") : undefined);
  return {
    readFile(path) {
      open();
      const e = files.get(path) ?? probeFile(path, maxFile) ?? fail("file read cannot be recorded");
      files.set(path, e);
      return e[0].kind !== "file" ? e[0] : { ...e[0], bytes: Buffer.from(e[0].bytes) };
    },
    readDir(path) {
      open();
      const e = dirs.get(path) ?? probeDir(path) ?? fail("directory listing cannot be recorded");
      dirs.set(path, e);
      return e[0].kind !== "dir" ? e[0] : { ...e[0], entries: [...e[0].entries] };
    },
    git: (where, argv) => (open(), recordGit(where, argv, gitCtx)),
    readLedger: (ledgerPath) => (open(), readLedgerRec(ledgerPath, ledgerCtx)),
    recordLedger: (ledgerPath, pre) => (open(), recordLedgerRec(ledgerPath, pre, ledgerCtx)),
    verify(opts) {
      closed = true;
      const inv = opts?.invalidates ?? defaultInv;
      const max = opts?.tailMaxBytes ?? DEFAULT_TAIL_MAX_BYTES;
      for (const [p, b] of files) if (!okNode(probeFile(p, maxFile), b)) return false;
      for (const [p, b] of dirs) if (!okNode(probeDir(p), b)) return false;
      for (const q of gitCtx.cache.values()) if (!verifyGit(q, exec)) return false;
      for (const l of ledgerCtx.cache.values()) if (!verifyLedger(l, inv, max)) return false;
      return true;
    },
  };
}
