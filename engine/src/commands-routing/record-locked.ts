// The receipt of a `--catalog` recording. Python opens its ranking inputs after it takes the reviews
// lock, so what was read before it counts only while nothing changed. Under the lock, and once the
// receipt is written, the call answers here: a defer would rank or record it again.
import { lstatSync } from "node:fs";

import type { PyJson } from "../commands/landing/forge/py-json.ts";
import { skillVersion } from "../commands/ops/usage-store.ts";
import { reviewWriter, type ReviewWrite } from "../commands/review/review-append.ts";
import { underReviewsLock } from "../commands/review/reviews-lock.ts";
import {
  gatePorts,
  GATE_RECORD_WARNING,
  parseGateStamp,
  recordGate,
  type Gate,
} from "./defer-gate-ports.ts";
import type { Target } from "./record-write.ts";
import { selectionRecorded, type Row } from "./select-ledger.ts";
import {
  checkSelectLocks,
  ID_IN_USE,
  ledgerAccessFailed,
  RESTORE_LEDGER,
  surfaceLockTimeout,
  writableLedger,
} from "./select-lock-preflight.ts";
import {
  action,
  conflictDefer,
  deferNow,
  finish,
  handled,
  isConflict,
  mustSurface,
  type LockedInputs,
  type RoutingResult,
} from "./types.ts";

const CHANGED = "select inputs changed while waiting for the reviews lock; rerun select";
const ATTEMPTS = 3;

const inHand = (error: unknown): boolean => mustSurface(error) && !isConflict(error);

/** Rerank simple catalog calls under the lock. Ranges must restart outside it. */
export function lockedInputs(select?: () => RoutingResult): LockedInputs {
  const locked: LockedInputs = { held: false, again };
  return locked;
  function again(): never {
    // A range needs Git and correction history. Never gather them under the reviews lock.
    if (!select) return finish(handled(1, [action(CHANGED)]));
    locked.held = true;
    for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
      try {
        const result = select();
        if (result.kind === "handled") finish(result);
        break;
      } catch (error) {
        if (inHand(error)) throw error;
        if (!isConflict(error)) break;
      }
    }
    return finish(handled(1, [action(CHANGED)]));
  }
}

function stampOf(real: string): string {
  const info = lstatSync(real, { throwIfNoEntry: false });
  return info === undefined ? "" : `${info.dev}:${info.ino}:${info.size}`;
}

/** `failed`: the ledger write broke off; Python prints only the action, with exit 1. */
export type Recorded = { action: string; failed?: true; gateNotes?: readonly string[] };

type Receipt = {
  locked: LockedInputs;
  ranged?: boolean | undefined;
  row: Row;
  run: string;
  action: string;
  gate: Pick<Gate, "label" | "repo"> & { stamp: string };
  /** The digest of the gate inputs; a gate left pending warns without it. */
  digest: string | undefined;
  marks: PyJson[];
  cwd: string;
};

/** `gate.passed()`: a gate another call left pending meanwhile resolves, in any ledger layout. */
function passGate(real: string, target: Target, receipt: Receipt, writer: ReviewWrite): string[] {
  const notes: string[] = [];
  const { digest, marks, cwd } = receipt;
  const { stamp, ...gate } = receipt.gate;
  const append = (event: Record<string, string>) => {
    const marked = new Map<string, PyJson>(Object.entries(event));
    if (marks.length > 0) marked.set("ref_shadow", marks);
    writer(marked as unknown as Row, () => undefined);
  };
  try {
    const ports = gatePorts(real, { map: target.assets, text: "" }, cwd, target.env, notes);
    const passed: Gate = {
      ...gate,
      now: () => parseGateStamp(stamp),
      gate: "select",
      inputs: () => deferNow("the gate inputs need Python"),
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

/** `receipts.record`, then `gate.passed()`, in Python's lock order. */
export function recordLocked(target: Target, given: Receipt): Recorded {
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
  const verify = () =>
    journal.verify(target.invalidates === undefined ? {} : { invalidates: target.invalidates });
  try {
    const real = writableLedger(ledger);
    if (!locked.held) {
      checkSelectLocks(real, run, target.gatesIndex);
      writer.check();
      target.hooks?.beforeLock?.(target.attempt ?? 0);
    }
    const record = (seen?: string): Recorded => {
      const check = () => {
        if (seen === stampOf(real)) return undefined;
        if (given.ranged === true) return CHANGED;
        return selectionRecorded(real, run) ? ID_IN_USE : undefined;
      };
      const refused = writer(row, check, undefined, target.companion);
      if (refused !== undefined) return { action: refused, failed: true };
      return { action: given.action, gateNotes: passGate(real, target, given, writer) };
    };
    if (locked.held) {
      if (!verify()) return conflictDefer("the host changed meanwhile");
      return record();
    }
    return underReviewsLock(real, locks, () => {
      const start = target.hooks?.onLockMs === undefined ? 0 : globalThis.performance.now();
      try {
        const seen = stampOf(real);
        if (!verify()) return locked.again();
        return record(seen);
      } catch (error) {
        if (inHand(error) || ledgerAccessFailed(error)) throw error;
        return finish(handled(1, [action(CHANGED)]));
      } finally {
        target.hooks?.onLockMs?.(globalThis.performance.now() - start);
      }
    });
  } catch (error) {
    surfaceLockTimeout(error);
    if (!ledgerAccessFailed(error)) throw error;
    return { action: RESTORE_LEDGER, failed: true };
  }
}
