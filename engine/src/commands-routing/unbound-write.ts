import type { PyObject } from "../commands/landing/forge/py-json.ts";
import {
  appendLocked,
  appendPreflight,
  ledgerPath,
  requireSafeWriteLock,
} from "../commands/ledger/store.ts";
import { reviewRotation } from "../commands/review/review-storage.ts";
import type { SelectHost } from "./select-host.ts";
import { RESTORE_LEDGER } from "./select-lock-preflight.ts";
import { action, deferNow, handled, type RoutingEnv, type RoutingResult } from "./types.ts";
import { receiptHost } from "./unbound-host.ts";
import { lockedRecheck } from "./unbound-layout.ts";

const duplicate = "pass a fresh --run-id (or --run-id auto); this ID already exists in the ledger";

// Python ranks before the writer lock. The host identity is created after every check that can
// hand off, because a call that wrote anything can no longer defer.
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
  const gates = host.ledger + ".gates.json";
  if (host.journal.readFile(gates).kind !== "absent") deferNow("pending unbound gate");
  const rotation = reviewRotation({ map: host.assets, text: "" }, env.env);
  appendPreflight(path, rotation);
  requireSafeWriteLock({ real: path });
  const receipt = receiptHost(env.env, row);
  if (!host.journal.verify()) deferNow("receipt inputs changed");
  const recheck = lockedRecheck(path, gates, run);
  try {
    env.selectHooks?.beforeLock?.(0);
    const written = appendLocked(
      path,
      true,
      () => {
        if (recheck.fresh()) return receipt.line;
        receipt.host();
        return undefined;
      },
      undefined,
      rotation,
      recheck.orphaned,
    );
    // Python retries a used ID, and its next layout check refuses the orphaned stream first.
    if (!written)
      return handled(
        1,
        [action(recheck.orphaned() ? RESTORE_LEDGER : duplicate)],
        receipt.warning(),
      );
    lines.splice(lines.length - 1, 0, ...passed());
    return handled(0, lines, receipt.warning());
  } catch (error) {
    recheck.surface(error);
    receipt.host();
    return handled(1, [action(RESTORE_LEDGER)], receipt.warning());
  }
}
export { unboundGate } from "./unbound-gate.ts";
