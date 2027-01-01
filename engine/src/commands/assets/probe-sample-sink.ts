import { dirname, join } from "node:path";

import { preference } from "../../core/assets.ts";
import type { YamlMap } from "../../core/yaml.ts";
import { rotateAt } from "../ledger/log-assets.ts";
import { fixedClockWriteNote } from "../ledger/write-policy.ts";
import * as res from "../shared/result.ts";
import type { ProbeHistory } from "./probe-barrier.ts";
import type * as h from "./probe-live-args.ts";
import { preflightQuotaHistory } from "./probe-quota-history.ts";
import type { QuotaSampleRow } from "./probe-sample-helpers.ts";

export function appendQuotaSamples(
  ledger: string,
  samples: readonly QuotaSampleRow[],
  iso: string,
  min: number,
  env: h.Env = process.env,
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

type Input = {
  p: h.ParsedLiveProbe;
  raw: string;
  env: h.Env;
  cwd: string;
  nowIso: string;
  a: YamlMap;
  preText: string | undefined;
  existed: boolean;
};
type Rows = readonly QuotaSampleRow[];
export type QuotaSampleSink = (l: string, s: Rows, iso: string, min: number) => void;
type QuotaHistory = ProbeHistory<{ rotation: number }>;
function sampleMinutes(a: YamlMap): number {
  const m = preference(a, "ledger.quota_sample_min_minutes");
  return typeof m === "number" && Number.isInteger(m) && m >= 0 ? m : 15;
}

export const ledgerPath = (st: Input): string =>
  st.p.ledger ?? join(dirname(st.raw), "ledger.jsonl");

export function planQuotaHistory(
  st: Input,
  known: Rows | undefined,
  sink: QuotaSampleSink | undefined,
): QuotaHistory {
  if (known?.length === 0 || (!st.existed && !st.p.init)) return { kind: "none" };
  const note = fixedClockWriteNote(st.p, st.env);
  if (note !== undefined) return { kind: "skip", note };
  const ledger = ledgerPath(st);
  const min = sampleMinutes(st.a);
  const publish = preflightQuotaHistory(
    {
      ledger,
      cwd: st.cwd,
      env: st.env,
      assetsText: st.preText,
      splitPolicy: "defer",
      iso: st.nowIso,
      min,
    },
    known,
    sink ? (rows) => sink(ledger, rows, st.nowIso, min) : undefined,
  );
  return {
    kind: "append",
    binding: {
      rotation: rotateAt(st.a),
    },
    publish,
  };
}

export function flushSamples(
  st: { history: QuotaHistory; rows: Rows },
  emits: h.ProbeEmit[],
): boolean {
  if (st.history.kind !== "append" || !st.rows.length) return true;
  try {
    st.history.publish(st.rows);
  } catch (error) {
    if (error instanceof res.Deferral) {
      const code = (error.cause as NodeJS.ErrnoException | undefined)?.code;
      if (code !== "EACCES" && code !== "EPERM") return false;
    }
    if (res.finishedResult(error) !== undefined) throw error;
    emits.push({
      text: "advisory: quota history could not be saved; restore ledger access and rerun probe",
      compact: true,
    });
  }
  return true;
}
