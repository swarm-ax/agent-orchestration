import { dirname, join } from "node:path";

import { logAssets, namedLedger } from "../commands/ledger/log-assets.ts";
import { logCheckoutRepo } from "../commands/ledger/log-repo.ts";
import { ledgerLines } from "../commands/ledger/reader.ts";
import { ledgerPath } from "../commands/ledger/store.ts";
import { parseEntryLine } from "../host/ledger.ts";
import { checkoutRoot } from "./checkout.ts";
import { deferNow, type LedgerEnv } from "./types.ts";

/** Python puts the default ledger beside the assets file. */
export function reportLedger(given: string, assets: string, cwd: string): string {
  return ledgerPath(namedLedger(given, cwd) ?? join(dirname(assets), "ledger.jsonl"));
}

/** Resolve a configured checkout with the same policy and alias readers as `log`. */
export function configuredReportRepo(env: LedgerEnv): string {
  const caller = env.env ?? deferNow("the caller's environment is unknown");
  const { repoKey } = logAssets(env.cwd, env.assetsPath, caller, true);
  const cwd = checkoutRoot(env) ?? env.cwd;
  return logCheckoutRepo({ cwd, env: caller }, repoKey) ?? deferNow("repository name needs Python");
}

/** Whether a `report` row for this repository and event is already there. */
export function recordedReport(ledger: string, repo: string, event: string): boolean {
  let found = false;
  // Exhaust the reader even after a match so it can detect a concurrent rotation.
  for (const line of ledgerLines(ledger, { stable: true })) {
    const row = parseEntryLine(line.text, true);
    if (row?.event === "report" && row.repo === repo && row.ref === event) found = true;
  }
  return found;
}
