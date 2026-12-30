// The backlog's lines of one ledger segment at a time: the shared streaming reader, and the shared
// summary cache for archives. Memory grows with what is kept, not with the file.
import { closeSync } from "node:fs";

import { cacheAllowed } from "../commands-ledger/history-archives.ts";
import { linesOf, openSegment, type ReadFailure } from "../commands/ledger/reader.ts";
import {
  loadArchiveReduced,
  persistReducedWrites,
  type PendingReducedWrite,
} from "../host/ledger-cache.ts";
import { retention, RETAINED } from "../host/ledger.ts";
import { UnsupportedBacklog } from "./identity.ts";
import { BACKLOG_EVENTS, mayHoldEvent, type SegmentLines } from "./ledger-source.ts";

type Env = Readonly<Record<string, string | undefined>>;

/** Python also splits on a bare CR, which the streaming reader does not. */
class CarriageReturns extends Error {}

const cannotRead = (kind: ReadFailure, reason: string): never => {
  if (reason === "ledger has carriage returns") throw new CarriageReturns();
  throw new UnsupportedBacklog(kind === "encoding" ? "ledger is not strict UTF-8" : reason);
};

function scan(fd: number, path: string): SegmentLines {
  const hold = retention();
  const seen = { pos: 0 };
  const kept: [number, string][] = [];
  for (const { pos, text } of linesOf(fd, path, { events: BACKLOG_EVENTS, fail: cannotRead }, seen))
    if (mayHoldEvent(text)) {
      hold(text.length);
      kept.push([pos, text]);
    }
  return { count: seen.pos, kept };
}

function parseSegment(value: unknown): SegmentLines | undefined {
  const { count, kept } = (value ?? {}) as Partial<SegmentLines>;
  if (typeof count !== "number" || !Number.isSafeInteger(count) || !Array.isArray(kept))
    return undefined;
  const sound = (kept as unknown[]).every((item) => {
    if (!Array.isArray(item)) return false;
    const [offset, raw] = item as unknown[];
    const inside =
      typeof offset === "number" && Number.isSafeInteger(offset) && offset >= 0 && offset < count;
    return inside && typeof raw === "string";
  });
  return sound ? { count, kept } : undefined;
}

// The event list is part of the identity: a new backlog event must miss the old files.
const ARCHIVE_SPEC = {
  id: "backlog-lines:" + BACKLOG_EVENTS.join(","),
  version: 1,
  parse: parseSegment,
};

function activeLines(path: string): SegmentLines {
  const segment = openSegment(path, cannotRead) ?? cannotRead("access", "ledger is gone");
  try {
    return scan(segment.fd, path);
  } finally {
    closeSync(segment.fd);
  }
}

type SegmentReader = {
  /** A new attempt: forget what the last one kept. */
  restart: () => void;
  /** `undefined` when only a whole read can split this segment. */
  lines: (suffix: string) => SegmentLines | undefined;
  save: () => void;
};

/**
 * One read of the ledger at `path`. An archive never changes, so its lines may come from the cache;
 * the active file is read every time. `save` writes the cache once the whole read has answered.
 */
export function segmentReader(path: string, env: Env): SegmentReader {
  const cacheEnv = cacheAllowed(path, env) ? env : { ...env, AO_LEDGER_CACHE: "0" };
  const pending = new Map<string, PendingReducedWrite>();
  const chars = new Map<string, number>();
  const load = (suffix: string): SegmentLines => {
    if (suffix === "") return activeLines(path);
    const spec = { ...ARCHIVE_SPEC, reduce: (fd: number) => scan(fd, path + suffix) };
    const loaded = loadArchiveReduced(path + suffix, spec, cacheEnv);
    if (loaded.pending !== undefined) pending.set(suffix, loaded.pending);
    return loaded.value;
  };
  return {
    restart: () => chars.clear(),
    lines: (suffix) => {
      let lines: SegmentLines;
      try {
        lines = load(suffix);
      } catch (error) {
        if (error instanceof CarriageReturns) return undefined;
        throw error;
      }
      chars.set(
        suffix,
        lines.kept.reduce((sum, [, raw]) => sum + raw.length, 0),
      );
      let total = 0;
      for (const size of chars.values()) total += size;
      if (total > RETAINED) throw new UnsupportedBacklog("backlog ledger exceeds the read bound");
      return lines;
    },
    save: () => {
      persistReducedWrites([...pending.values()], cacheEnv);
    },
  };
}
