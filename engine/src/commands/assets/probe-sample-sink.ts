import type { Env } from "./probe-live-args.ts";
import { preflightQuotaHistory } from "./probe-quota-history.ts";
import type { QuotaSampleRow } from "./probe-sample-helpers.ts";

export function preflightQuotaSamples(
  ledger: string,
  samples: readonly QuotaSampleRow[],
  iso: string,
  min: number,
  env: Env,
): void {
  if (samples.length === 0) return;
  preflightQuotaHistory(
    { ledger, cwd: process.cwd(), env, assetsText: undefined, splitPolicy: "defer", iso, min },
    samples,
  );
}

export function appendQuotaSamples(
  ledger: string,
  samples: readonly QuotaSampleRow[],
  iso: string,
  min: number,
  env: Env = process.env,
): void {
  if (samples.length === 0) return;
  preflightQuotaHistory({
    ledger,
    cwd: process.cwd(),
    env,
    assetsText: undefined,
    splitPolicy: "defer",
    iso,
    min,
  })(samples);
}
