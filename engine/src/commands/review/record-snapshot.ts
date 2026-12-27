// One immutable ledger for the turn and its nested history, identity and cap readers.
import { closeSync, existsSync } from "node:fs";
import { dirname, resolve } from "node:path";

import { RETAINED } from "../../host/ledger.ts";
import {
  archivesOf,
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
import { captureLedgerRevision, unaffectedTail } from "./tail-guard.ts";

export type { ReviewsLock };

type Ports = ViewPorts & {
  readonly locks?: ReviewsLock;
  readonly realpath: (path: string) => string;
  readonly makedirs: (folder: string) => void;
  readonly refresh: () => void;
};

function readLines(scan: LedgerScan): LedgerLine[] {
  const lines: LedgerLine[] = [];
  let remaining = RETAINED;
  function keep(line: LedgerLine) {
    remaining -= line.text.length + 64;
    if (remaining < 0) throw new Defer("review snapshot exceeds the ledger retention budget");
    lines.push(line);
  }
  const fail = (_kind: string, reason: string): never => {
    throw new Defer(reason);
  };
  const seen = { pos: 0 };
  for (const path of scan.archives) {
    const segment = openSegment(path, fail);
    if (!segment) throw new Defer("review archive disappeared");
    try {
      for (const line of linesOf(segment.fd, path, { fail }, seen)) keep(line);
    } finally {
      closeSync(segment.fd);
    }
  }
  let number = 0;
  for (const text of streamLedgerLines(scan.readActiveChunks()))
    keep({ pos: seen.pos++, segment: scan.real, number: ++number, text });
  return lines;
}

function snapshot(path: string, ports: Ports) {
  const journal = createReadJournal();
  const abs = resolve(path);
  const { lines, before } = journal.scanLedger(abs, (scan) => ({
    lines: readLines(scan),
    before: captureLedgerRevision(abs),
  }));
  const use = <T>(work: () => T) => withLedgerSnapshot(path, lines, work);
  const entries = use(() => deferBeforeLock(ports));
  // Journal verification can hash the prefix and recent archives. Do that before locking.
  if (!journal.verify({ tailMaxBytes: 0 })) return undefined;
  const current = () => {
    // The dry preflight leaves a missing ledger folder absent.
    if (existsSync(dirname(abs))) archivesOf(abs);
    // Even a non-review row can change checkout identity or history.
    return unaffectedTail(before, captureLedgerRevision(abs), abs, () => true);
  };
  return { use, entries, current };
}

export function withReviewSnapshot<T>(
  path: string,
  ports: Ports,
  work: (entries: ReturnType<ViewPorts["entries"]>) => T,
): T {
  for (let attempt = 0; attempt < 3; attempt++) {
    let view;
    try {
      view = snapshot(path, ports);
    } catch (error) {
      const reason = deferralReason(error);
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
  throw new Defer("review ledger kept changing while waiting for the reviews lock");
}
