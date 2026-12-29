import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";

import { RETAINED } from "../../host/ledger.ts";
import {
  archivesOf,
  streamLedgerLines,
  withLedgerSnapshot,
  type LedgerLine,
} from "../ledger/reader.ts";
import { deferralReason } from "../shared/result.ts";
import {
  createReadJournal,
  loadGovernanceArchives,
  persistGovernanceSummaries,
  type LedgerScan,
} from "./entry-e1.ts";
import { Defer } from "./report-text.ts";
import { reviewsLockBudget, underReviewsLock, type ReviewsLock } from "./reviews-lock.ts";
import {
  ALWAYS_IRRELEVANT_EVENTS,
  captureLedgerRevision,
  createInvalidates,
  unaffectedTail,
  type RelevanceTarget,
} from "./tail-guard.ts";

export type { ReviewsLock };

type Env = Readonly<Record<string, string | undefined>>;
type Ports = {
  readonly env?: Env;
  readonly locks?: ReviewsLock & { readonly lockWaitMs?: number; readonly limitMs?: number };
  readonly realpath: (path: string) => string;
  readonly makedirs: (folder: string) => void;
  readonly refresh: () => void;
};

function fail(_kind: string, reason: string): never {
  throw new Defer(reason);
}
function isUsage(text: string): boolean {
  try {
    const row: unknown = JSON.parse(text);
    return typeof row === "object" && row !== null && "event" in row && row.event === "usage";
  } catch {
    return false;
  }
}

function activeLines(chunks: Iterable<Buffer>, pos0: number, number0: number, segment: string) {
  const lines: LedgerLine[] = [];
  let [pos, number, carriage] = [pos0, number0, false];
  function* bytes() {
    for (const chunk of chunks) {
      carriage ||= chunk.includes(13);
      yield chunk;
    }
  }
  for (const text of streamLedgerLines(bytes(), fail)) {
    const line = { pos: pos++, number: ++number, segment, text };
    if (!isUsage(text)) lines.push(line);
  }
  return { lines, pos, number, carriage };
}

function bounded(lines: readonly LedgerLine[]): LedgerLine[] {
  let remaining = RETAINED;
  for (const line of lines) {
    remaining -= line.text.length + 64;
    if (remaining < 0) throw new Defer("review snapshot exceeds the ledger retention budget");
  }
  return [...lines];
}

// The archive loader throws plain errors; a caller of the snapshot takes only deferrals.
function governanceArchives(scan: LedgerScan, env: Env) {
  try {
    return loadGovernanceArchives(scan.archives, env, {
      reviewLines: true,
      maxRetainedChars: RETAINED,
    });
  } catch (error) {
    if (deferralReason(error) !== undefined || !(error instanceof Error)) throw error;
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      throw new Defer("review archive disappeared");
    throw new Defer("review archive cannot be read");
  }
}

type LedgerView = ReturnType<typeof activeLines>;
export function readReviewLines(scan: LedgerScan, env: Env, save = true): LedgerView {
  if (env.PYTHONINTMAXSTRDIGITS !== undefined && scan.archives.length > 0)
    throw new Defer("review archive needs the configured JSON integer limit");
  const batch = governanceArchives(scan, env);
  if (batch.retainedExceeded) throw new Defer("review archives exceed retention");
  const archived = batch.entries.map(([pos, row]) => {
    const { text, archivePath: segment, number } = row;
    if (typeof text !== "string" || typeof segment !== "string" || typeof number !== "number")
      throw new Defer("invalid cached review line");
    return { pos, text, segment, number };
  });
  const active = activeLines(scan.readActiveChunks(), batch.lineCount, 0, scan.real);
  const lines = bounded([...archived, ...active.lines]);
  if (save) persistGovernanceSummaries(batch.pending, env);
  return { ...active, lines };
}

function snapshot(abs: string, env: Env, invalidates: ReturnType<typeof createInvalidates>) {
  const journal = createReadJournal();
  const view = journal.scanLedger(
    abs,
    (scan) => {
      const before = captureLedgerRevision(scan.real);
      return { ...readReviewLines(scan, env), real: scan.real, before };
    },
    { onRacyLargeArchive: () => undefined },
  );
  return journal.verify({ invalidates }) ? view : undefined;
}

const scanConflicts = new Set([
  "ledger changed",
  "ledger changed before scan",
  "ledger layout changed during scan",
  "ledger rewritten during scan",
  "archive changed during scan",
  "review archive disappeared",
  "ledger parent appeared",
  "invalid archive segment",
]);

function lock(path: string, ports: Ports, locks: ReviewsLock, expected: string, work: () => void) {
  ports.makedirs(dirname(path));
  const real = resolve(ports.realpath(path));
  if (real !== expected) return;
  underReviewsLock(real, locks, () => {
    if (real !== resolve(ports.realpath(path))) return;
    if (existsSync(dirname(path))) archivesOf(real, fail);
    work();
  });
}
export type PrepareReview = (lines: readonly LedgerLine[], current: () => boolean) => void;

export function withReviewSnapshot<T>(
  path: string,
  ports: Ports,
  target: RelevanceTarget,
  prepare: (lines: readonly LedgerLine[], current: () => boolean) => () => T,
): T {
  const abs = resolve(path);
  const env = ports.env ?? process.env;
  const locks = ports.locks ?? reviewsLockBudget(env);
  const scoped = createInvalidates(target);
  const invalidates: typeof scoped = (row) =>
    !ALWAYS_IRRELEVANT_EVENTS.has(row.event as string) && scoped(row);
  let conflicts = 0;
  let last: ReturnType<typeof snapshot>;
  function commit(view: NonNullable<typeof last>): { answer: T } | undefined {
    const current = () =>
      unaffectedTail(view.before, captureLedgerRevision(view.real), view.real, invalidates);
    const finish = withLedgerSnapshot(path, view.lines, () => prepare(view.lines, current));
    let result: { answer: T } | undefined;
    lock(abs, ports, locks, view.real, () => {
      if (!current()) return;
      ports.refresh();
      result = { answer: finish() };
    });
    return result;
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      last = snapshot(abs, env, invalidates);
    } catch (error) {
      const reason = deferralReason(error);
      if (reason !== undefined && scanConflicts.has(reason)) continue;
      if (reason !== undefined) throw new Defer(reason);
      throw error;
    }
    if (!last) continue;
    const result = commit(last);
    if (result) return result.answer;
    conflicts++;
  }
  const eligible = () => (locks.lockWaitMs ?? 0) < Math.min(5000, locks.limitMs ?? Infinity);
  if (last && conflicts === 3 && eligible()) {
    const view = last;
    const delta: { before?: ReturnType<typeof captureLedgerRevision>; tail?: Buffer } = {};
    lock(abs, ports, locks, view.real, () => {
      if (!eligible()) return;
      const before = captureLedgerRevision(view.real);
      if (
        unaffectedTail(view.before, before, view.real, () => false, {
          onTail: (chunk) => void (delta.tail = chunk),
        })
      )
        delta.before = before;
    });
    if (delta.before) {
      const more = activeLines(delta.tail ? [delta.tail] : [], view.pos, view.number, view.real);
      const result = commit({
        ...view,
        before: delta.before,
        lines: bounded([...view.lines, ...more.lines]),
      });
      if (result) return result.answer;
    }
  }
  throw new Defer("the ledger changed meanwhile");
}
