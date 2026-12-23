// `history --gates` (`_gate_history` in orch_ledger_audit.py). Read only: no lock, no gate index.
import { repoKey, validRepoName } from "../commands/landing/identity.ts";
import { instant } from "../commands/ledger/gate-rows.ts";
import { gateLines, gateStats } from "../commands/ledger/gate-stats.ts";
import type { HistoryAssets } from "../commands/ledger/history-assets.ts";
import { rowsOf } from "../commands/ledger/history-rows.ts";
import { text, type Flags } from "./argv.ts";
import { handled, refuse, type LedgerCommandResult } from "./types.ts";

/** `_gate_history`: its refusals in Python's order, then one line per gate. It reads no gate index. */
export function gateView(flags: Flags, source: HistoryAssets): LedgerCommandResult {
  if (["--last", "--role", "--hide-amounts"].some((name) => flags.has(name)))
    refuse("use history --gates with optional --since, --repo, or --ref");
  const since = flags.has("--since") ? instant(text(flags, "--since")) : undefined;
  if (flags.has("--since") && since?.offset !== true)
    refuse("pass an ISO timestamp with a UTC offset to --since");
  const name = text(flags, "--repo");
  if (flags.has("--repo") && !validRepoName(name))
    refuse("pass a canonical repository name or alias to --repo");
  // `historyAssets` defers any repository alias, so the key is the whole answer.
  const repo = name === "" ? "" : repoKey(name);
  const filter = { since: since?.micros ?? null, repo, ref: text(flags, "--ref") };
  const stats = gateStats(rowsOf(source.folder), { ...filter, routes: new Map() });
  return handled(0, gateLines(stats));
}
