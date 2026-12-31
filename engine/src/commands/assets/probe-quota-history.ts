import { isAbsolute } from "node:path";

import { parseAssets, preference } from "../../core/assets.ts";
import { rotateAt } from "../ledger/log-assets.ts";
import { checkRotationSegments } from "../ledger/rotate-segment.ts";
import * as store from "../ledger/store.ts";
import { deferNow, deferralReason } from "../shared/result.ts";
import { checkProbeLayout, checkProbeMarkers } from "./probe-ledger-layout.ts";
import type { QuotaSampleRow, Env } from "./probe-live-args.ts";
import { probeFileInRealParent, probePath } from "./probe-paths.ts";
import { sampleBatch } from "./probe-quota-batch.ts";
import { checkHost, checkWriter, hostEnv } from "./probe-quota-target.ts";

type HistoryInput = {
  readonly ledger: string;
  readonly cwd: string;
  readonly env: Env;
  readonly assetsText: string | undefined;
  readonly splitPolicy?: "defer" | "refuse";
  readonly iso: string;
  readonly min: number;
};
type Rows = readonly QuotaSampleRow[];

function rotation(input: HistoryInput, path: string): number {
  const text = input.assetsText;
  if (text === undefined) return store.ROTATE_BYTES;
  const parsed = parseAssets(text, "<assets>", undefined, true, true);
  if (!parsed.ok) deferNow("assets are not a mapping");
  const layout = preference(parsed.assets, "ledger.layout");
  checkProbeLayout(path, layout, input.splitPolicy ?? "refuse");
  return rotateAt(parsed.assets);
}

function checkLayout(path: string, limit: number): string {
  const real = store.ledgerPath(path, true);
  checkRotationSegments(real);
  store.appendPreflight(real, limit);
  return real;
}

// Keep admission independent of sampling. The live caller can skip this whole operation,
// and can still validate a known batch before it commits the assets edit.
export function preflightQuotaHistory(
  input: HistoryInput,
  known?: Rows,
  sink?: (rows: Rows) => void,
): (samples: Rows) => void {
  const { ledger, cwd, iso, min } = input;
  if (
    !isAbsolute(cwd) ||
    !ledger ||
    ledger.endsWith("/") ||
    ledger.includes("\0") ||
    ledger.includes("\ufffd")
  )
    deferNow("ledger path needs Python");
  const path = probePath(cwd, ledger).raw;
  const destination = probeFileInRealParent(path);
  const limit = rotation(input, destination);
  checkProbeMarkers(destination, input.splitPolicy ?? "refuse");
  if (!Number.isSafeInteger(min) || min < 0) deferNow("quota sampling interval needs Python");
  const real = checkLayout(destination, limit);
  const env = hostEnv(input.env, cwd);
  checkHost(env, real);
  const host = store.prepareHostId(env);
  const batch = sampleBatch(real, iso, min);
  if (known) batch(known);
  checkWriter(real + store.LEDGER_LOCK);
  let attempted = false;
  return (samples) => {
    if (attempted) throw new Error("quota history publication already attempted");
    attempted = true;
    if (samples.length === 0) return;
    if (checkLayout(probeFileInRealParent(path), limit) !== real)
      deferNow("quota history path changed");
    checkHost(env, real);
    if (sink) return sink(samples);
    store.prepareLedgerDir(real);
    let failure: unknown;
    const ok = store.appendBestEffort(
      real,
      () => {
        try {
          if (checkLayout(probeFileInRealParent(path), limit) !== real)
            deferNow("quota history path changed");
          checkHost(env, real);
          const current = host.value === undefined ? host : store.prepareHostId(env);
          return batch(samples)(current.ensure());
        } catch (error) {
          failure = error;
          throw error;
        }
      },
      limit,
    );
    if (deferralReason(failure) !== undefined) throw failure;
    if (!ok) throw new store.AppendFailed("quota history could not be saved");
  };
}
