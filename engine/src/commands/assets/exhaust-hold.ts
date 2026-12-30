import { dirname, join } from "node:path";

import { exhaustedTier } from "../../commands-routing/exhausted-tier.ts";
import { implementerOffers } from "../../commands-routing/reviewer-rank.ts";
import type { SelectHost } from "../../commands-routing/select-host.ts";
import { selectJournal } from "../../commands-routing/select-journal.ts";
import type { YamlMap } from "../../core/entry.ts";
import * as models from "../../reviewer-selection/entry.ts";
import { deferNow } from "../shared/result.ts";
import { recordResume, type Resume } from "./exhaust-reselect.ts";
import { fmtOff, type Now } from "./exhaust-reset.ts";

type WorkerHold = {
  assets: YamlMap;
  catalog: models.Catalog;
  now: Now;
  path: string;
  ledger: string;
  history: SelectHost["rows"];
  pairs: readonly string[];
  complexity: string;
  risk: string;
  ref: string;
  text: string;
};

function quotaBlocked(reason: string): boolean {
  return (
    reason === "provider exhausted" ||
    (reason.startsWith("group ") && reason.endsWith(" exhausted")) ||
    reason.startsWith("model individually exhausted (until ")
  );
}

/** A worker can hold here only if every offered route is quota-blocked.
 * If any route could run below tier Python may stage, proceed, or ask. */
export function workerHold(input: WorkerHold): {
  followup: Resume;
  notes: [string, string][];
  action: string;
} {
  const { assets, catalog, now, pairs, complexity, risk, ref, text } = input;
  const host: SelectHost = {
    assets,
    catalog,
    resolve: models.resolver(catalog),
    now: { ms: now.ms, offsetMinutes: now.off },
    plansDir: join(dirname(input.path), "plans"),
    ledger: input.ledger,
    rows: input.history,
    unranked: [],
    pending: [],
    journal: selectJournal().journal,
  };
  const offers = implementerOffers(
    { available: pairs, complexity, risk, implementer: "", untracked: true },
    host,
  );
  const blocked = new Set(
    offers.scan.notes.filter(([, reason]) => quotaBlocked(reason)).map(([pair]) => pair),
  );
  if (
    offers.scan.rows.length > 0 ||
    offers.scan.granted.size > 0 ||
    pairs.some((pair) => !blocked.has(pair))
  )
    deferNow("selection fallback needs Python");
  const result = exhaustedTier(offers, host, pairs, offers.rt, offers.floor);
  if (result === undefined) deferNow("no exhausted offer meets the tier");
  const after =
    result.reset === undefined ? undefined : fmtOff(result.reset.ms + 120_000, result.reset.off);
  const followup = recordResume(text, now, ref, result.needs, after, offers.poolId);
  const when = after ?? "the earliest reset (time unknown)";
  return {
    followup,
    notes: offers.scan.notes,
    action: `hold until ${when}; follow-up ${followup.recorded}: schedule its wakeup`,
  };
}
