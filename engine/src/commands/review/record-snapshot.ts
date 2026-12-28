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
import { rejectMalformed } from "./ledger-read.ts";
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
function archiveText(value: unknown): string {
  if (Object.is(value, -0)) return "-0";
  if (typeof value === "number" && !Number.isSafeInteger(value))
    throw new Defer("an imprecise review archive number");
  if (Array.isArray(value)) return `[${value.map(archiveText).join(",")}]`;
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if ("\0float" in value) {
    const n = value["\0float"];
    const token = Object.is(n, -0) ? "-0" : String(n);
    return token.includes("e") || token.includes(".") ? token : token + ".0";
  }
  const fields = Object.entries(value).map(
    ([key, item]) => JSON.stringify(key) + ":" + archiveText(item),
  );
  return `{${fields.join(",")}}`;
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
  let [pos, number] = [pos0, number0];
  for (const text of streamLedgerLines(chunks, fail)) {
    const line = { pos: pos++, number: ++number, segment, text };
    if (!isUsage(text)) lines.push(line);
  }
  return { lines, pos, number };
}

function bounded(lines: readonly LedgerLine[]): LedgerLine[] {
  let remaining = RETAINED;
  for (const line of lines) {
    remaining -= line.text.length + 64;
    if (remaining < 0) throw new Defer("review snapshot exceeds the ledger retention budget");
  }
  return [...lines];
}

type LedgerView = ReturnType<typeof activeLines>;
export function readReviewLines(scan: LedgerScan, env: Env, save = true): LedgerView {
  if (env.PYTHONINTMAXSTRDIGITS !== undefined && scan.archives.length > 0)
    throw new Defer("review archive needs the configured JSON integer limit");
  const batch = loadGovernanceArchives(scan.archives, env, { maxRetainedChars: RETAINED });
  if (batch.retainedExceeded) throw new Defer("review archives exceed retention");
  if (batch.firstMalformed)
    rejectMalformed(batch.firstMalformed.archivePath, batch.firstMalformed.line);
  const archived = batch.entries.map(([pos, row]) => ({
    pos,
    text: archiveText(row),
    segment: scan.real,
    number: pos + 1,
  }));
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
export function withReviewSnapshot<T>(
  path: string,
  ports: Ports,
  target: RelevanceTarget,
  prepare: () => () => T,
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
    const finish = withLedgerSnapshot(path, view.lines, prepare);
    let result: { answer: T } | undefined;
    lock(abs, ports, locks, view.real, () => {
      if (!unaffectedTail(view.before, captureLedgerRevision(view.real), view.real, invalidates))
        return;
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
