// The receipt of a `--catalog` recording. Python opens its ranking inputs after it takes the reviews
// lock, so what was read before it counts only while nothing changed. Under the lock, and once the
// receipt is written, the call answers here: a defer would rank or record it again.
import { lstatSync } from "node:fs";

import type { PyJson } from "../commands/landing/forge/py-json.ts";
import { skillVersion } from "../commands/ops/usage-store.ts";
import type { Row } from "../commands/review/projection.ts";
import { reviewWriter, type ReviewWrite } from "../commands/review/review-append.ts";
import { underReviewsLock, type ReviewsLock } from "../commands/review/reviews-lock.ts";
import { gatePorts, GATE_RECORD_WARNING, recordGate, type Gate } from "./defer-gate-ports.ts";
import type { Target } from "./record-write.ts";
import { selectionRecorded } from "./select-ledger.ts";
import {
  checkSelectLocks,
  ledgerAccessFailed,
  RESTORE_LEDGER,
  surfaceLockTimeout,
  writableLedger,
} from "./select-lock-preflight.ts";
import {
  action,
  conflictDefer,
  finish,
  handled,
  isConflict,
  mustSurface,
  type LockedInputs,
  type RoutingResult,
} from "./types.ts";

const ID_IN_USE = "pass a fresh --run-id (or --run-id auto); this ID already exists in the ledger";
const CHANGED = "select inputs changed while waiting for the reviews lock; rerun select";
const ATTEMPTS = 3;

type Written = { refused?: string; notes: string[] };

export const idInUse = (lines: readonly string[]): never =>
  finish(handled(1, [...lines, action(ID_IN_USE)]));

const inHand = (error: unknown): boolean => mustSurface(error) && !isConflict(error);

/** The inputs of a call whose lock found them changed: `select` runs again with the lock held. */
export function lockedInputs(select: (locked: LockedInputs) => RoutingResult): LockedInputs {
  const again = (): never => {
    for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
      try {
        const result = select({ held: true, again });
        if (result.kind === "handled") finish(result);
        break;
      } catch (error) {
        if (inHand(error)) throw error;
        if (!isConflict(error)) break;
      }
    }
    return finish(handled(1, [action(CHANGED)]));
  };
  return { held: false, again };
}

/** Runs `work` under the reviews lock while `verify` holds, else `again`. */
export function underLockedInputs<T>(
  real: string,
  locks: ReviewsLock,
  verify: () => boolean,
  { held, again }: LockedInputs,
  work: (seen: string | undefined) => T,
): T {
  if (held) return work(undefined);
  return underReviewsLock(real, locks, () => {
    const seen = stampOf(real);
    if (!verify()) return again();
    try {
      return work(seen);
    } catch (error) {
      if (inHand(error) || ledgerAccessFailed(error)) throw error;
      return finish(handled(1, [action(CHANGED)]));
    }
  });
}

function stampOf(real: string): string {
  const info = lstatSync(real, { throwIfNoEntry: false });
  return info === undefined ? "" : `${info.dev}:${info.ino}:${info.size}`;
}

type Receipt = {
  locked: LockedInputs;
  row: Row;
  run: string;
  gate: Pick<Gate, "label" | "repo" | "now">;
  /** The digest of the gate inputs; only a gate left pending needs it. */
  digest: () => string;
  marks: PyJson[];
  cwd: string;
};

/** `gate.passed()`: a gate another call left pending meanwhile resolves, in any ledger layout. */
function passGate(real: string, target: Target, receipt: Receipt, writer: ReviewWrite): string[] {
  const notes: string[] = [];
  const { gate, digest, marks, cwd } = receipt;
  const append = (event: Record<string, string>) => {
    const marked = new Map<string, PyJson>(Object.entries(event));
    if (marks.length > 0) marked.set("ref_shadow", marks);
    writer(marked as unknown as Row, () => undefined);
  };
  try {
    const ports = gatePorts(real, { map: target.assets, text: "" }, cwd, target.env, notes);
    const passed: Gate = {
      ...gate,
      gate: "select",
      inputs: () => null,
      inputDigest: digest,
      retryAfter: null,
      grants: new Map(),
    };
    recordGate({ ...ports, append }, passed, null);
  } catch {
    // The receipt is written, so every failure is Python's telemetry warning.
    notes.push(GATE_RECORD_WARNING);
  }
  return notes;
}

/** `digest`, computed now: the journal that vouches for its inputs closes under the lock. */
function readNow(digest: () => string): () => string {
  try {
    const value = digest();
    return () => value;
  } catch (error) {
    return () => {
      throw error;
    };
  }
}

/** `receipts.record`, then `gate.passed()`, in Python's lock order. */
export function recordLocked(target: Target, given: Receipt): Written {
  const { ledger, env, journal, locks } = target;
  const { locked, row, run } = given;
  const file = journal.readFile(target.assetsPath);
  if (file.kind !== "file") return conflictDefer("the host changed meanwhile");
  const assets = { map: target.assets, text: file.bytes.toString("utf8") };
  const writer = reviewWriter(ledger, assets, {
    env,
    skillVersion: skillVersion(),
    locks,
    ordered: true,
  });
  const receipt = { ...given, digest: readNow(given.digest) };
  const verify = () =>
    journal.verify(target.invalidates === undefined ? {} : { invalidates: target.invalidates });
  try {
    const real = writableLedger(ledger);
    if (!locked.held) {
      checkSelectLocks(real, run, target.gatesIndex);
      writer.check();
      target.hooks?.beforeLock?.(target.attempt ?? 0);
    }
    return underLockedInputs(real, locks, verify, locked, (seen) => {
      const refused = writer(row, () =>
        (seen === undefined || seen !== stampOf(real)) && selectionRecorded(real, run)
          ? ID_IN_USE
          : undefined,
      );
      if (refused !== undefined) return { refused, notes: [] };
      return { notes: passGate(real, target, receipt, writer) };
    });
  } catch (error) {
    surfaceLockTimeout(error);
    if (!ledgerAccessFailed(error)) throw error;
    return { refused: RESTORE_LEDGER, notes: [] };
  }
}
