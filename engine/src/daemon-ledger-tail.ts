import { lstatSync, readdirSync, readFileSync, type Stats } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { SQLOutputValue } from "node:sqlite";

import { record } from "./contracts.ts";
import type { Boot } from "./index-store/boot.ts";
import {
  Rebuild,
  anchor,
  canonical,
  read,
  type FileStamp,
  type Manifest,
} from "./index-store/cursor.ts";
import { pythonRegex } from "./parity/regex.ts";
import { cleanRef } from "./projection/clean-ref.ts";
import { ScannerRequired, decode } from "./projection/fold.ts";
import { count, sqliteCode } from "./projection/sqlite.ts";

const TAIL_BUDGET = 65_536;
const GEN_RE = pythonRegex("^[0-9a-f]{32}\\Z");
const SEGMENT_SUFFIX_RE = pythonRegex(
  "^(?:\\.order|(?:\\.usage\\.jsonl)?(?:\\.(?:archive|rollup)-[0-9]{16})?)\\Z",
);
const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export type FallbackReason =
  | "disabled"
  | "no_index"
  | "boot_mismatch"
  | "unsafe_path"
  | "unsafe_cache"
  | "wal_active"
  | "corrupt"
  | "busy"
  | "stale"
  | "unterminated"
  | "too_many_candidates"
  | "source_changed"
  | "io_error";

export class SessionFallback extends Error {
  readonly reason: FallbackReason;
  constructor(reason: FallbackReason) {
    super(reason);
    this.reason = reason;
  }
}

export type CandidateRow = { index: number; start: number; bytes: string; position: number };

export type SegmentRow = {
  id: number;
  stream: "decision" | "usage";
  path: string;
  dev: string;
  ino: string;
  offset: number;
  anchor_hash: string;
  physical_lines: number;
  source_stamp: string;
  usage_count: number;
};

export type MetaRow = {
  order_identity: string | null;
  order_offset: number;
  order_anchor: string | null;
  usage_count: number;
  revision: string;
};

export type TailState = {
  sources: Map<number, { base: number; file: FileStamp; index: number }>;
  scanned: number;
  bytes: number;
  total: number;
  rows: CandidateRow[];
  usageKeys: Set<string>;
  identities: Set<string>;
};

export function parseSegment(seg: Record<string, SQLOutputValue>, ledger: string): SegRow {
  const path = String(seg.path);
  const stream = seg.stream;
  if (!path.startsWith(ledger) || (stream !== "decision" && stream !== "usage"))
    throw new SessionFallback("corrupt");
  return {
    id: count(seg.id),
    stream,
    path,
    dev: String(seg.dev),
    ino: String(seg.ino),
    offset: count(seg.offset),
    anchor_hash: String(seg.anchor_hash),
    physical_lines: count(seg.physical_lines),
    source_stamp: String(seg.source_stamp),
    usage_count: count(seg.usage_count),
  };
}
type SegRow = SegmentRow;

function ledgerSuffixesOnDisk(ledger: string): string[] {
  const base = basename(ledger);
  const out: string[] = [];
  for (const name of readdirSync(dirname(ledger))) {
    if (!name.startsWith(base)) continue;
    const suffix = name.slice(base.length);
    if (SEGMENT_SUFFIX_RE.test(suffix)) out.push(suffix);
  }
  return out;
}

export function verifyFilesExact(ledger: string, files: Manifest): void {
  const present = new Set<string>();
  for (const file of files) {
    present.add(file.suffix);
    const s = lstatSync(ledger + file.suffix, { bigint: true, throwIfNoEntry: false });
    if (!s) throw new SessionFallback("stale");
    if (!s.isFile() || s.nlink !== 1n) throw new SessionFallback("unsafe_path");
    if (
      String(s.dev) !== file.dev ||
      String(s.ino) !== file.ino ||
      s.size !== BigInt(file.size) ||
      `${s.mtimeNs}:${s.ctimeNs}` !== file.stamp
    )
      throw new SessionFallback("stale");
  }
  for (const suffix of ledgerSuffixesOnDisk(ledger))
    if (!present.has(suffix)) throw new SessionFallback("stale");
}

export function discoverFiles(ledger: string): Manifest {
  const suffixes = ledgerSuffixesOnDisk(ledger);
  if (!suffixes.includes("")) throw new SessionFallback("no_index");
  const files: Manifest = [];
  for (const suffix of suffixes) {
    const s = lstatSync(ledger + suffix, { bigint: true, throwIfNoEntry: false });
    if (!s) throw new SessionFallback("stale");
    if (!s.isFile() || s.nlink !== 1n) throw new SessionFallback("unsafe_path");
    files.push({
      suffix,
      dev: String(s.dev),
      ino: String(s.ino),
      size: count(Number(s.size)),
      stamp: `${s.mtimeNs}:${s.ctimeNs}`,
    });
  }
  return canonical(files);
}

export function checkOrder(ledger: string, files: Manifest, meta: MetaRow): void {
  const order = files.find((f) => f.suffix === ".order");
  if (meta.order_identity === null) {
    if (order) throw new SessionFallback("stale");
    return;
  }
  const sameId =
    order !== undefined &&
    meta.order_identity.startsWith(`${order.dev}:${order.ino}:`) &&
    order.size >= meta.order_offset;
  if (!sameId) throw new SessionFallback("stale");
  if (
    order.size === meta.order_offset &&
    `${order.dev}:${order.ino}:${order.stamp}` !== meta.order_identity
  )
    throw new SessionFallback("stale");
  if (order.size > 0 && !["S", "M"].includes(read(ledger, order, order.size - 1, 1).toString()))
    throw new SessionFallback("stale");
  if (anchor(ledger, order, meta.order_offset) !== meta.order_anchor)
    throw new SessionFallback("stale");
}

function parseTailLine(bytes: Buffer): ReturnType<typeof decode> {
  let payload: string;
  try {
    payload = UTF8.decode(bytes);
  } catch {
    throw new SessionFallback("corrupt");
  }
  if (payload.length === 0) return null;
  try {
    JSON.parse(payload);
  } catch {
    throw new SessionFallback("corrupt");
  }
  return decode(payload);
}

function scanTailBytes(
  data: Buffer,
  stream: "decision" | "usage",
  base: number,
  fileOffset: number,
  fileIndex: number,
  refKey: string | null | undefined,
  tail: TailState,
): number {
  let lines = 0;
  for (let start = 0; start < data.length;) {
    let end = start;
    while (end < data.length && data[end] !== 10 && data[end] !== 13) end++;
    const bytes = data.subarray(start, end);
    const entry = parseTailLine(bytes);
    const position = count(base + lines++);
    if (entry !== null) {
      if (typeof entry.idempotency_key === "string") tail.identities.add(entry.idempotency_key);
      if (entry.event === "usage") {
        tail.total = count(tail.total + 1);
        if (typeof entry.run_key === "string") tail.usageKeys.add(entry.run_key);
      } else if (entry.event !== "quota-sample" && entry.event !== "runtime-evidence") {
        if (stream === "usage") throw new SessionFallback("corrupt");
        if (
          refKey !== undefined &&
          cleanRef(typeof entry.ref === "string" ? entry.ref : null) === refKey
        )
          tail.rows.push({
            index: fileIndex,
            start: count(fileOffset + start),
            bytes: bytes.toString("base64"),
            position,
          });
      }
    }
    start = end + (end + 1 < data.length && data[end] === 13 && data[end + 1] === 10 ? 2 : 1);
  }
  return lines;
}

export function scanTails(
  ledger: string,
  files: Manifest,
  segments: SegmentRow[],
  usageCount: number,
  refKey?: string | null,
): TailState {
  const byId = new Map<string, { file: FileStamp; index: number }>();
  for (const [index, file] of files.entries())
    if (file.suffix !== ".order") byId.set(`${file.dev}:${file.ino}`, { file, index });
  const rem = { decision: TAIL_BUDGET, usage: TAIL_BUDGET };
  const tail: TailState = {
    sources: new Map(),
    scanned: 0,
    bytes: 0,
    total: usageCount,
    rows: [],
    usageKeys: new Set(),
    identities: new Set(),
  };
  let base = 0;
  for (const seg of segments) {
    const match = byId.get(`${seg.dev}:${seg.ino}`);
    if (!match) throw new SessionFallback("stale");
    byId.delete(`${seg.dev}:${seg.ino}`);
    const { file, index } = match;
    const stream = file.suffix.startsWith(".usage.jsonl") ? "usage" : "decision";
    if (stream !== seg.stream || file.size < seg.offset) throw new SessionFallback("stale");
    tail.sources.set(seg.id, { base, file, index });
    let added = 0;
    if (file.size === seg.offset) {
      const mtimeMoved = seg.source_stamp.split(":")[0] !== file.stamp.split(":")[0];
      if (file.stamp !== seg.source_stamp && (seg.path === ledger + file.suffix || mtimeMoved))
        throw new SessionFallback("stale");
      if (anchor(ledger, file, seg.offset) !== seg.anchor_hash) throw new SessionFallback("stale");
    } else {
      const gap = file.size - seg.offset;
      if ((rem[stream] -= gap) < 0 || anchor(ledger, file, seg.offset) !== seg.anchor_hash)
        throw new SessionFallback("stale");
      const data = read(ledger, file, seg.offset, gap);
      if (data[data.length - 1] !== 10) throw new SessionFallback("unterminated");
      added = scanTailBytes(
        data,
        stream,
        count(base + seg.physical_lines),
        seg.offset,
        index,
        refKey,
        tail,
      );
      tail.scanned = count(tail.scanned + added);
      tail.bytes = count(tail.bytes + gap);
    }
    base = count(base + seg.physical_lines + added);
  }
  if (byId.size > 0) throw new SessionFallback("stale");
  return tail;
}

export type FallbackReply = { status: "disabled" | "fallback"; reason: FallbackReason };
export type Ptr = { schema: 1; generation: string; boot: Boot };

export const fb = (reason: FallbackReason): FallbackReply => ({
  status: reason === "disabled" ? "disabled" : "fallback",
  reason,
});

export function isPrivate(s: Stats, dir: boolean): boolean {
  const uid = process.getuid?.();
  return (
    uid !== undefined &&
    s.uid === uid &&
    (s.mode & 0o077) === 0 &&
    (dir ? s.isDirectory() : s.isFile() && s.nlink === 1)
  );
}

const validBootLen = (v: unknown): v is string =>
  typeof v === "string" && v.length > 0 && v.length <= 128;

export function statStamp(path: string): string | undefined {
  const s = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!s) return undefined;
  return `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
}

export function readPointer(cacheDir: string): { ptr: Ptr; stamp: string } {
  let cur = cacheDir;
  for (let i = 0; i < 4; i++) {
    const s = lstatSync(cur, { throwIfNoEntry: false });
    if (!s) throw new SessionFallback("no_index");
    if (!isPrivate(s, true) || cur.lastIndexOf("/") <= 0) throw new SessionFallback("unsafe_cache");
    cur = cur.slice(0, cur.lastIndexOf("/"));
  }
  const ptrPath = join(cacheDir, "current");
  const s = lstatSync(ptrPath, { throwIfNoEntry: false });
  if (!s) throw new SessionFallback("no_index");
  if (!isPrivate(s, false) || s.size > 1024) throw new SessionFallback("unsafe_cache");
  const stamp = statStamp(ptrPath);
  if (stamp === undefined) throw new SessionFallback("no_index");
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(ptrPath, "utf8"));
  } catch {
    throw new SessionFallback("no_index");
  }
  if (
    !record(raw) ||
    Object.keys(raw).length !== 3 ||
    raw.schema !== 1 ||
    typeof raw.generation !== "string" ||
    !GEN_RE.test(raw.generation) ||
    !record(raw.boot) ||
    Object.keys(raw.boot).length !== 2 ||
    !validBootLen(raw.boot.kind) ||
    !validBootLen(raw.boot.value)
  )
    throw new SessionFallback("corrupt");
  return {
    ptr: {
      schema: 1,
      generation: raw.generation,
      boot: { kind: raw.boot.kind, value: raw.boot.value },
    },
    stamp,
  };
}

export function mapError(error: unknown): FallbackReply {
  if (error instanceof SessionFallback) return fb(error.reason);
  const code = sqliteCode(error);
  if (code === 5 || code === 6) return fb("busy");
  if (code === 11 || code === 26 || error instanceof Rebuild) return fb("corrupt");
  if (error instanceof ScannerRequired) return fb("stale");
  if (error instanceof Error && error.message === "Source changed") return fb("source_changed");
  return fb("io_error");
}

export function sliceRow(
  ledger: string,
  tail: TailState,
  row: Record<string, SQLOutputValue>,
): { source: { base: number; file: FileStamp; index: number }; start: number; bytes: Buffer } {
  const source = tail.sources.get(count(row.segment));
  if (!source) throw new SessionFallback("stale");
  const start = count(row.byte_start);
  return { source, start, bytes: read(ledger, source.file, start, count(row.byte_len)) };
}
