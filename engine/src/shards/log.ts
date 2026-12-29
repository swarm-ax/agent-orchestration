import { decode } from "./hlc.ts";
import { withPrivate, type FileInfo, type ShardFs } from "./safe-fs.ts";

export type ShardRecord = Readonly<Record<string, unknown>> & { readonly hlc: string };
export type Entry = { readonly offset: number; readonly record: ShardRecord };

/** Per-shard high-water mark: how far a reader consumed one shard log. */
export type Watermark = {
  readonly shard: string;
  readonly inode: number;
  readonly offset: number;
  readonly anchorOffset: number;
  readonly anchor: string;
  readonly hlc: string;
};

export type ReadResult = {
  readonly entries: Entry[];
  /** Offsets of complete lines that are not valid records (sealed torn writes). */
  readonly torn: number[];
  readonly watermark: Watermark;
};

export class ShardRewrittenError extends Error {}

const NEWLINE = 10;
const decoder = new TextDecoder("utf-8", { fatal: true });

function parseLine(bytes: Uint8Array): ShardRecord | undefined {
  try {
    const value: unknown = JSON.parse(decoder.decode(bytes));
    if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
    const hlc: unknown = (value as Record<string, unknown>).hlc;
    return typeof hlc === "string" && decode(hlc) !== undefined
      ? (value as ShardRecord)
      : undefined;
  } catch {
    return undefined;
  }
}

type Scan = { entries: Entry[]; torn: number[]; end: number; last: number };

/** Parse complete lines of `bytes` found at `base`; a trailing line without "\n" is left unread. */
function scan(bytes: Uint8Array, base: number, partialHead: boolean): Scan {
  const found: Scan = { entries: [], torn: [], end: base, last: -1 };
  let start = partialHead ? bytes.indexOf(NEWLINE) + 1 : 0;
  if (start === 0 && partialHead) return found;
  for (let stop = bytes.indexOf(NEWLINE, start); stop >= 0; stop = bytes.indexOf(NEWLINE, start)) {
    const record = parseLine(bytes.subarray(start, stop));
    if (record === undefined) found.torn.push(base + start);
    else found.entries.push({ offset: base + start, record });
    found.last = base + start;
    start = stop + 1;
  }
  found.end = base + start;
  return found;
}

export function origin(shard: string): Watermark {
  return { shard, inode: 0, offset: 0, anchorOffset: 0, anchor: "", hlc: "" };
}

function rewritten(mark: Watermark): ShardRewrittenError {
  return new ShardRewrittenError(
    `Shard ${mark.shard} changed under its watermark; action: rebuild the projection from origin`,
  );
}

function since(fs: ShardFs, handle: number, info: FileInfo, mark: Watermark): ReadResult {
  const { offset, anchorOffset } = mark;
  if (offset > 0 && (info.inode !== mark.inode || info.size < offset)) throw rewritten(mark);
  if (offset > 0 && fs.digest(fs.read(handle, anchorOffset, offset - anchorOffset)) !== mark.anchor)
    throw rewritten(mark);
  const bytes = fs.read(handle, offset, info.size - offset);
  const found = scan(bytes, offset, false);
  let hlc = mark.hlc;
  for (const entry of found.entries) if (entry.record.hlc > hlc) hlc = entry.record.hlc;
  if (found.last < 0) return { entries: found.entries, torn: found.torn, watermark: mark };
  const anchor = fs.digest(bytes.subarray(found.last - offset, found.end - offset));
  const watermark = { ...mark, inode: info.inode, offset: found.end, anchorOffset: found.last };
  return { entries: found.entries, torn: found.torn, watermark: { ...watermark, anchor, hlc } };
}

/** The result for a missing log: empty from origin, rewritten under any later mark. */
export function missingLog(mark: Watermark): ReadResult {
  if (mark.offset > 0) throw rewritten(mark);
  return { entries: [], torn: [], watermark: mark };
}

/** Read complete records after `mark`, in append order, through the safe file layer. */
export function readLog(fs: ShardFs, path: string, mark: Watermark): ReadResult {
  const read = (handle: number, info: FileInfo) => since(fs, handle, info, mark);
  return withPrivate(fs, path, "read", read, () => missingLog(mark));
}

/** The last valid stamp, and whether the log ends with "\n" (false after a torn write). */
export function tail(
  fs: ShardFs,
  handle: number,
  size: number,
): { stamp?: string; sealed: boolean } {
  if (size === 0) return { sealed: true };
  let sealed: boolean | undefined;
  for (let span = 65536; ; span *= 2) {
    const start = Math.max(0, size - span);
    const bytes = fs.read(handle, start, size - start);
    sealed ??= bytes.length > 0 && bytes[bytes.length - 1] === NEWLINE;
    const last = scan(bytes, start, start > 0).entries.at(-1);
    if (last !== undefined) return { stamp: last.record.hlc, sealed };
    if (start === 0) return { sealed };
  }
}

/** The highest stamp any watermark has seen, to resume a clock or report sync progress. */
export function highWater(marks: Iterable<Watermark>): string | undefined {
  let best: string | undefined;
  for (const mark of marks)
    if (mark.hlc !== "" && (best === undefined || mark.hlc > best)) best = mark.hlc;
  return best;
}
