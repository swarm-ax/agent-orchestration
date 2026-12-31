import { randomUUID } from "node:crypto";

import type { PyObject } from "../commands/landing/forge/py-json.ts";
import { parsedLine } from "../commands/ledger/gate-state.ts";
import {
  appendLocked,
  appendPreflight,
  hostLine,
  ledgerPath,
  requireSafeWriteLock,
} from "../commands/ledger/store.ts";
import { skillVersion } from "../commands/ops/usage-store.ts";
import { reviewEntries } from "../commands/review/ledger-read.ts";
import { reviewRotation } from "../commands/review/review-storage.ts";
import type { SelectHost } from "./select-host.ts";
import { RESTORE_LEDGER } from "./select-lock-preflight.ts";
import { action, deferNow, handled, type RoutingEnv, type RoutingResult } from "./types.ts";

const events = ["select", "select-receipt", "dispatch-check"];
const duplicate = "pass a fresh --run-id (or --run-id auto); this ID already exists in the ledger";

function fresh(path: string, run: string): boolean {
  let used = false;
  for (const [, row] of reviewEntries(path, { strict: true, events }))
    if (row.get("run_id") === run) used = true;
  return !used;
}

// Python ranks before the writer lock. Only deduplication reads the latest rows.
export function writeUnbound(
  host: SelectHost,
  env: RoutingEnv,
  row: PyObject,
  run: string,
  success: RoutingResult,
): RoutingResult {
  const path = ledgerPath(host.ledger);
  if (path !== host.ledger) deferNow("redirected receipt ledger");
  const source = host.journal.readFile(host.ledger + ".gates.json");
  if (source.kind !== "absent") deferNow("pending unbound gate");
  const rotation = reviewRotation({ map: host.assets, text: "" }, env.env);
  appendPreflight(path, rotation);
  requireSafeWriteLock({ real: path });
  const line = hostLine(env.env, (id) =>
    parsedLine(row, { host: id, key: randomUUID().replaceAll("-", ""), version: skillVersion() }),
  );
  if (!host.journal.verify()) deferNow("receipt inputs changed");
  env.selectHooks?.beforeLock?.(0);
  try {
    const written = appendLocked(
      path,
      true,
      () => (fresh(path, run) ? line : undefined),
      undefined,
      rotation,
    );
    return written ? success : handled(1, [action(duplicate)]);
  } catch {
    return handled(1, [action(RESTORE_LEDGER)]);
  }
}
