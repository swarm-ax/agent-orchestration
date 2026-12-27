// One immutable ledger for the turn and its nested history, identity and cap readers.
import { closeSync, existsSync } from "node:fs";
import { dirname, resolve } from "node:path";

import { RETAINED } from "../../host/ledger.ts";
import {
  archivesOf,
  ledgerLines,
  linesOf,
  openSegment,
  streamLedgerLines,
  withLedgerSnapshot,
  type LedgerLine,
} from "../ledger/reader.ts";
import { deferralReason } from "../shared/result.ts";
import { createReadJournal, type LedgerScan } from "./entry-e1.ts";
import { deferBeforeLock, type ViewPorts } from "./record-view.ts";
import { Defer } from "./report-text.ts";
import { underReviewsLock, type ReviewsLock } from "./reviews-lock.ts";
import {
  ALWAYS_IRRELEVANT_EVENTS,
  captureLedgerRevision,
  createInvalidates,
  unaffectedTail,
  type RelevanceTarget,
  type TailInvalidates,
} from "./tail-guard.ts";

export type { ReviewsLock };

type Ports = ViewPorts & {
  readonly locks?: ReviewsLock;
  readonly realpath: (path: string) => string;
  readonly makedirs: (folder: string) => void;
  readonly refresh: () => void;
};

// As Python's snapshot, drop usage rows, before charging retention. Undecodable lines stay for
// the strict reader, and positions still count every physical line.
function isUsage(text: string): boolean {
  try {
    const row: unknown = JSON.parse(text);
    return typeof row === "object" && row !== null && "event" in row && row.event === "usage";
  } catch {
    return false;
  }
}

function retained(source: Iterable<LedgerLine>): LedgerLine[] {
  const lines: LedgerLine[] = [];
  let remaining = RETAINED;
  for (const line of source) {
    if (isUsage(line.text)) continue;
    remaining -= line.text.length + 64;
    if (remaining < 0) throw new Defer("review snapshot exceeds the ledger retention budget");
    lines.push(line);
  }
  return lines;
}

function fail(_kind: string, reason: string): never {
  throw new Defer(reason);
}

function* readLines(scan: LedgerScan): Generator<LedgerLine> {
  const seen = { pos: 0 };
  for (const path of scan.archives) {
    const segment = openSegment(path, fail);
    if (!segment) throw new Defer("review archive disappeared");
    try {
      yield* linesOf(segment.fd, path, { fail }, seen);
    } finally {
      closeSync(segment.fd);
    }
  }
  let number = 0;
  for (const text of streamLedgerLines(scan.readActiveChunks(), fail))
    yield { pos: seen.pos++, segment: scan.real, number: ++number, text };
}

function snapshot(path: string, ports: Ports, invalidates: TailInvalidates) {
  const journal = createReadJournal();
  const abs = resolve(path);
  const { lines, before } = journal.scanLedger(abs, (scan) => ({
    lines: retained(readLines(scan)),
    before: captureLedgerRevision(abs),
  }));
  const use = <T>(work: () => T) => withLedgerSnapshot(path, lines, work);
  const entries = use(() => deferBeforeLock(ports));
  // Journal verification can hash the prefix and recent archives. Do that before locking.
  if (!journal.verify({ invalidates })) return undefined;
  const current = () => {
    // The dry preflight leaves a missing ledger folder absent.
    if (existsSync(dirname(abs))) archivesOf(abs, fail);
    return unaffectedTail(before, captureLedgerRevision(abs), abs, invalidates);
  };
  return { use, entries, current };
}

const scanConflicts = new Set([
  "ledger changed",
  "ledger changed before scan",
  "ledger layout changed during scan",
  "ledger rewritten during scan",
  "archive changed during scan",
  "ledger parent appeared",
  "review archive disappeared",
  "invalid archive segment",
]);

export function withReviewSnapshot<T>(
  path: string,
  ports: Ports,
  target: RelevanceTarget,
  work: (entries: ReturnType<ViewPorts["entries"]>) => T,
): T {
  const scoped = createInvalidates(target);
  const invalidates: TailInvalidates = (row) =>
    !(typeof row.event === "string" && ALWAYS_IRRELEVANT_EVENTS.has(row.event)) && scoped(row);
  for (let attempt = 0; attempt < 3; attempt++) {
    let view;
    try {
      view = snapshot(path, ports, invalidates);
    } catch (error) {
      const reason = deferralReason(error);
      if (reason !== undefined && scanConflicts.has(reason)) continue;
      if (reason !== undefined) throw new Defer(reason);
      throw error;
    }
    if (!view) continue;
    ports.makedirs(dirname(resolve(path)));
    const real = ports.realpath(path);
    const result = underReviewsLock(real, ports.locks, () => {
      if (real !== ports.realpath(path) || !view.current()) return undefined;
      ports.refresh();
      return { answer: view.use(() => work(view.entries())) };
    });
    if (result) return result.answer;
  }
  // Like dispatch-check, serialize one final rebuild only after sustained contention.
  ports.makedirs(dirname(resolve(path)));
  const real = ports.realpath(path);
  return underReviewsLock(real, ports.locks, () => {
    if (real !== ports.realpath(path)) throw new Defer("review ledger path changed");
    ports.refresh();
    const lines = retained(ledgerLines(path, { stable: true, fail }));
    return withLedgerSnapshot(path, lines, () => work(deferBeforeLock(ports)()));
  });
}
