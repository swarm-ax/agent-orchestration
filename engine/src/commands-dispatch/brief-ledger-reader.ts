import { closeSync } from "node:fs";

import { linesOf, openSegment, type ReadFailure } from "../commands/ledger/reader.ts";
import { deferNow } from "../commands/shared/result.ts";

export class LedgerAccess extends Error {}
function fail(kind: ReadFailure): never {
  if (kind === "access") throw new LedgerAccess();
  return deferNow("active brief ledger needs Python");
}

/** Iterate only the active brief ledger, holding its descriptor until the caller finishes. */
export function* activeBriefLines(file: string, events: readonly string[]): Generator<string> {
  const active = openSegment(file, fail);
  if (active === undefined) return;
  try {
    for (const line of linesOf(active.fd, file, { events, fail }, { pos: 0 })) yield line.text;
  } finally {
    closeSync(active.fd);
  }
}
