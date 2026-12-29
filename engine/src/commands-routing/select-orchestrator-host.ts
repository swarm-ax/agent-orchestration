import { realpathSync } from "node:fs";

import { preference } from "../core/entry.ts";
import type { SelectInputs } from "./inputs.ts";
import { requireNoOwnerDecision } from "./owner-answer.ts";
import { ledgerOf } from "./record-state.ts";
import { loadSelectHost, type SelectHost } from "./select-host.ts";
export { saveArchiveCache, withArchiveMemo } from "./select-ledger.ts";
import { requireSafeReceiptLocks, watchSelectCheckouts } from "./select-journal.ts";
import { requireNoPlanTransfer } from "./select-subject.ts";
import { deferNow, type RoutingEnv, transfersSet, withoutPython } from "./types.ts";

export function loadSelfHost(
  ref: string,
  inputs: SelectInputs,
  env: RoutingEnv,
  harness: string,
  receipt: boolean,
  owner: import("./owner-result.ts").OwnerOutput,
): SelectHost & { tip: string | undefined } {
  const host = loadSelectHost(
    env,
    "",
    (early) => {
      requireNoOwnerDecision(early, owner, ref);
      const unwatched = watchSelectCheckouts(early.journal, [env.repoRoot], env);
      if (unwatched !== undefined) deferNow(unwatched);
    },
    { inputs, untracked: { harness, selectQuotaMetadata: true } },
  );
  if (host.pendingDefer !== undefined) deferNow(host.pendingDefer);
  const ledger = ledgerOf(host);
  let real: string;
  try {
    real = realpathSync.native(ledger);
  } catch {
    return deferNow("selection ledger needs Python");
  }
  if (real !== ledger) deferNow("redirected selection ledger");
  const { assets, rows, unranked } = host;
  if (
    transfersSet(preference(assets, "review.repo_transfers")) ||
    [...rows, ...unranked].some((row) =>
      row.event === "identity-correction"
        ? !withoutPython()
        : typeof row.ref === "string" &&
          row.ref.toLowerCase().includes(ref.toLowerCase()) &&
          !["select-receipt", "select"].includes(row.event as string),
    )
  )
    deferNow("self-selection identity needs Python");
  const tip = requireNoPlanTransfer(rows, env);
  if (receipt) requireSafeReceiptLocks(ledger);

  return { ...host, tip };
}
