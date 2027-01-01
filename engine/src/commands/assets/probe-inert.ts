import { dirname, join } from "node:path";

import { strip, type YamlMap } from "../../core/yaml.ts";
import { Defer, type Now } from "../../reviewer-selection/entry.ts";
import { deferNow, finish, finishedResult, handled } from "../shared/result.ts";
import { resolvePoolId } from "./admit.ts";
import { editFollowups } from "./followups-edit.ts";
import { followupExpiryDays, renderFollowups, shQuote, stampUnseen } from "./followups-read.ts";
import { offerParts } from "./followups-readiness.ts";
import { historyTime } from "./probe-clock.ts";
import type { ParsedLiveProbe } from "./probe-live-args.ts";

export { hasInvalidGroupValues } from "./probe-merge.ts";

const DATES = ["recorded_at", "after", "seen_at"];

/** `_followup_date` compares ledger-style instants, including naive dates in UTC. */
function probeFollowupDate(entry: YamlMap): bigint | undefined {
  let latest: bigint | undefined;
  let unknown = false;
  for (const key of DATES) {
    const value = entry.get(key);
    if (value === undefined || value === null || value === "") continue;
    const time = historyTime(value);
    if (time === undefined) unknown = true;
    else if (latest === undefined || time > latest) latest = time;
  }
  if (latest === undefined && unknown) deferNow("unmodelled probe follow-up date");
  return latest;
}

export function checkFollowups(assets: YamlMap): YamlMap[] {
  const items = assets.get("followups");
  if (items === undefined || items === null) return [];
  if (!Array.isArray(items)) deferNow("probe follow-ups need Python");
  const entries: YamlMap[] = [];
  for (const item of items) {
    if (!(item instanceof Map)) deferNow("probe follow-ups need Python");
    entries.push(item);
  }
  return entries;
}

/** `_observe_followups` as a pure edit of the same document as the provider refresh. */
export function stampUndated(text: string, entries: YamlMap[], seconds: string): string {
  const unseen = (item: YamlMap) => probeFollowupDate(item) === undefined;
  if (!entries.some(unseen)) return text;
  // The probe has already admitted the raw document and the active harness view.
  const edit = editFollowups(
    text,
    seconds,
    (_assets, rawEntries) => stampUnseen(rawEntries, seconds, unseen),
    {
      preserveHarnessOverrides: true,
    },
  );
  if (edit.status !== "ok") deferNow("probe follow-ups need Python");
  return edit.text;
}

type ReportScope = {
  p: Pick<ParsedLiveProbe, "discovery" | "full">;
  harness: string | undefined;
  providerIds: ReadonlySet<string> | undefined;
  raw: string;
  catalog: YamlMap;
  clock: { micros: bigint };
  now: Now;
  admitHostPauses?: boolean;
};

export type ProbeFollowupSummary = { lines: string[]; holds: string[]; count: number };
const emptySummary: ProbeFollowupSummary = { lines: [], holds: [], count: 0 };

/** An omitted offer list on the host reports from assets. An empty discovery skips the report. */
export function probeFollowups(
  assets: YamlMap,
  st: ReportScope,
  rerunAfterSampling?: readonly string[],
): ProbeFollowupSummary {
  try {
    return readProbeFollowups(assets, st);
  } catch (error) {
    // A live sample can make a follow-up ready or race a pause edit. Replaying it is unsafe.
    if (rerunAfterSampling !== undefined)
      finish(
        handled(1, [
          `action: follow-up report unavailable; check plans and rerun ${rerunAfterSampling.map(shQuote).join(" ")}`,
        ]),
      );
    if (error instanceof Defer) deferNow(error.message);
    // The pause command's repair result does not represent the refresh's decision.
    if (finishedResult(error) !== undefined) deferNow("unreadable pause state needs Python");
    throw error;
  }
}

function readProbeFollowups(assets: YamlMap, st: ReportScope): ProbeFollowupSummary {
  const { providerIds } = st;
  const available = st.p.discovery.pairs?.filter((pair) => {
    const [pool, model] = offerParts(pair);
    return (
      !pool ||
      !strip(model) ||
      providerIds === undefined ||
      providerIds.has(resolvePoolId(assets, pool))
    );
  });
  if (available?.length === 0 || (available === undefined && st.harness !== undefined))
    return emptySummary;
  const maxAge = BigInt(followupExpiryDays(assets)) * 86_400_000_000n;
  const active = checkFollowups(assets).filter((entry) => {
    const date = probeFollowupDate(entry);
    if (date === undefined) return true;
    return maxAge === 0n || st.clock.micros - date <= maxAge;
  });
  if (active.length === 0) return emptySummary;
  const projected = new Map(assets);
  projected.delete("harnesses");
  return renderFollowups(projected, active, st.now, {
    available,
    catalog: st.catalog,
    plans: join(dirname(st.raw), "plans"),
    full: st.p.full,
    dueOnly: true,
    checkActivePauses: available === undefined && st.admitHostPauses === true,
  });
}
