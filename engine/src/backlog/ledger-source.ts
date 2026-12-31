import { RETAINED } from "../host/ledger.ts";
import { pythonRegex } from "../parity/regex.ts";
import type { DatedRow } from "./distinct.ts";
import { UnsupportedBacklog, type Row } from "./identity.ts";
import { mapping, sourceJson, strictUtf8 } from "./source-json.ts";
import { ageMicros, backlogMicros } from "./timestamp.ts";

export const BACKLOG_EVENTS: readonly string[] = [
  "friction",
  "failure",
  "complete",
  "select",
  "filing",
  "retro-upstream",
  "review-round",
  "review-cap",
  "escalate",
  "gate",
  "dispatch",
  "dispatch-exempt",
  "dispatch-hold",
  "model-open",
  "model-rollback",
  "model-snapshot",
  "model-drift",
  "capability-quarantine",
  "effort-promotion",
];
const events = new Set<string>(BACKLOG_EVENTS);
const encodedEvents = BACKLOG_EVENTS.map((event) => JSON.stringify(event));
const archive = pythonRegex(String.raw`^\.archive-[0-9]{16}\Z`);
const sequence = pythonRegex(String.raw`^[0-9]{16}\Z`);
const breaks = pythonRegex("\r\n|\r|\n");
const nonAscii = pythonRegex(String.raw`[^\x00-\x7f]`);

type Segment = { suffix: string; revision: string };
type Entry = { line: number; row: Row; source: string };

/** One segment: its physical line count and the lines that may be backlog rows, by offset. */
export type SegmentLines = {
  count: number;
  kept: readonly (readonly [offset: number, raw: string])[];
};

/** Python's byte prefilter: only such a line can parse to a backlog row. */
function mayHoldEvent(raw: string): boolean {
  return raw.includes("\\u") || encodedEvents.some((event) => raw.includes(event));
}

/** What a kept line takes of the read bound: bytes, the unit of the file limits. */
export const lineBytes = (raw: string): number => Buffer.byteLength(raw, "utf8");

/** Collects one segment's candidate lines, refusing before they pass `limit` bytes. */
export function keeper(limit: number): {
  kept: [offset: number, raw: string][];
  offer: (offset: number, raw: string) => void;
} {
  const kept: [number, string][] = [];
  let left = limit;
  const offer = (offset: number, raw: string): void => {
    if (!mayHoldEvent(raw)) return;
    left -= lineBytes(raw);
    if (left < 0) throw new UnsupportedBacklog("backlog ledger exceeds the read bound");
    kept.push([offset, raw]);
  };
  return { kept, offer };
}

export type LedgerSource = {
  // Include presence-only .order and .usage.jsonl files. Fingerprint each file generation
  // and change, including the rollup index.
  inventory(): readonly Segment[];
  // `limit` is what is left of the read bound.
  read(suffix: string, limit?: number): Uint8Array;
  // Streams a segment, for one too large to hold whole; `undefined` leaves it to `read`.
  lines?(suffix: string, limit: number): SegmentLines | undefined;
  // A new attempt starts: drop what the last one gathered.
  restart?(): void;
};

function inventory(source: LedgerSource): Map<string, string> {
  const files = new Map<string, string>();
  for (const { suffix, revision } of source.inventory()) {
    if (suffix === ".order" || suffix === ".usage.jsonl")
      throw new UnsupportedBacklog("ledger requires the ordered two-stream reader");
    if (files.has(suffix)) throw new UnsupportedBacklog("duplicate ledger inventory entries");
    files.set(suffix, revision);
  }
  return files;
}

function ordered(source: LedgerSource, files: ReadonlyMap<string, string>): string[] {
  const archives = [...files.keys()].filter((name) => archive.test(name)).sort();
  if (files.has("")) archives.push("");
  if (!files.has(".rollup")) return archives;
  const raw = decode(source.read(".rollup"));
  if (nonAscii.test(raw)) throw new UnsupportedBacklog("ledger rollup index is not ASCII");
  const index = sourceJson(raw);
  const through = index?.through;
  if (
    (index?.version !== 1 && index?.version !== true) ||
    typeof through !== "string" ||
    !sequence.test(through) ||
    mapping(index.sources) === null
  )
    throw new UnsupportedBacklog("invalid ledger rollup index");
  const bundle = ".rollup-" + through;
  if (!files.has(bundle)) throw new UnsupportedBacklog("published ledger rollup is missing");
  return [bundle, ...archives.filter((name) => name === "" || name.slice(-16) > through)];
}

function decode(bytes: Uint8Array): string {
  try {
    return strictUtf8(bytes);
  } catch {
    throw new UnsupportedBacklog("ledger is not strict UTF-8");
  }
}

function split(bytes: Uint8Array, limit: number): SegmentLines {
  const lines = decode(bytes).split(breaks);
  if (lines.at(-1) === "") lines.pop();
  const { kept, offer } = keeper(limit);
  lines.forEach((raw, offset) => offer(offset, raw));
  return { count: lines.length, kept };
}

function collect(source: LedgerSource, files: ReadonlyMap<string, string>): Entry[] {
  const entries: Entry[] = [];
  let before = 0;
  let left = RETAINED;
  for (const suffix of ordered(source, files)) {
    const { count, kept } = source.lines?.(suffix, left) ?? split(source.read(suffix, left), left);
    for (const [offset, raw] of kept) {
      left -= lineBytes(raw);
      if (raw[0] === "\0" || raw[1] === "\0")
        throw new UnsupportedBacklog("ledger row could use Python's alternate JSON encoding");
      // Python's bytes JSON reader recognizes a leading UTF-8 BOM on the individual row.
      const row = sourceJson(raw.startsWith("\uFEFF") ? raw.slice(1) : raw);
      if (row !== null && typeof row.event === "string" && events.has(row.event))
        entries.push({ line: before + offset + 1, row, source: raw });
    }
    before += count;
  }
  return entries;
}

function stable(before: ReadonlyMap<string, string>, after: ReadonlyMap<string, string>): boolean {
  if (before.size !== after.size) return false;
  for (const [name, rev] of Array.from(before)) if (after.get(name) !== rev) return false;
  return true;
}

/** Retry rotations before returning any evidence. Neither the source nor its caches are written. */
export function readBacklogLedger(source: LedgerSource): Entry[] {
  for (let attempt = 0; attempt < 3; attempt++) {
    source.restart?.();
    const before = inventory(source);
    let entries: Entry[];
    try {
      entries = collect(source, before);
    } catch (error) {
      if (stable(before, inventory(source))) throw error;
      continue;
    }
    if (stable(before, inventory(source))) return entries;
  }
  throw new UnsupportedBacklog("ledger changed during the snapshot");
}

export function datedBacklog(rows: readonly Entry[], now: number): DatedRow[] {
  const dated: DatedRow[] = [];
  for (const { line, row } of rows) {
    const stamp = backlogMicros(row.ts);
    if (stamp !== null && ageMicros(now, stamp) >= 0) dated.push([line, row, stamp]);
  }
  return dated;
}
