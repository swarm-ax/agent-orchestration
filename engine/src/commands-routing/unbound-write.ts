import type { PyObject } from "../commands/landing/forge/py-json.ts";
import {
  appendLocked,
  appendPreflight,
  ledgerPath,
  requireSafeWriteLock,
} from "../commands/ledger/store.ts";
import { reviewEntries } from "../commands/review/ledger-read.ts";
import { reviewRotation } from "../commands/review/review-storage.ts";
import type { SelectHost } from "./select-host.ts";
import { RESTORE_LEDGER } from "./select-lock-preflight.ts";
import { action, deferNow, handled, type RoutingEnv, type RoutingResult } from "./types.ts";
import { receiptHost } from "./unbound-host.ts";

const events = ["select", "select-receipt", "dispatch-check"];
const duplicate = "pass a fresh --run-id (or --run-id auto); this ID already exists in the ledger";

function fresh(path: string, run: string): boolean {
  let used = false;
  for (const [, row] of reviewEntries(path, { strict: true, events, lastKeyWins: true }))
    if (row.get("run_id") === run) used = true;
  return !used;
}

// Python ranks before the writer lock. Refresh identity only after deduplication.
export function writeUnbound(
  host: SelectHost,
  env: RoutingEnv,
  row: PyObject,
  run: string,
  lines: string[],
  passed: () => string[],
): RoutingResult {
  const path = ledgerPath(host.ledger);
  if (path !== host.ledger) deferNow("redirected receipt ledger");
  const source = host.journal.readFile(host.ledger + ".gates.json");
  if (source.kind !== "absent") deferNow("pending unbound gate");
  const rotation = reviewRotation({ map: host.assets, text: "" }, env.env);
  appendPreflight(path, rotation);
  requireSafeWriteLock({ real: path });
  const receipt = receiptHost(env.env, row);
  if (!host.journal.verify()) deferNow("receipt inputs changed");
  try {
    receipt.initialize();
    env.selectHooks?.beforeLock?.(0);
    const written = appendLocked(
      path,
      true,
      () => (fresh(path, run) ? receipt.line() : undefined),
      undefined,
      rotation,
    );
    if (!written) return handled(1, [action(duplicate)]);
    lines.splice(lines.length - 1, 0, ...passed());
    return handled(0, lines, receipt.warning());
  } catch {
    return handled(1, [action(RESTORE_LEDGER)]);
  }
}
export { unboundGate } from "./unbound-gate.ts";
