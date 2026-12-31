import type { CommandResult } from "../shared/result.ts";
import type { SampleAct } from "./probe-live-args.ts";
import { quotaSamples, type ProbeRecord, type QuotaSampleRow } from "./probe-sample-helpers.ts";

type Answer = Extract<CommandResult, { status: "handled" }>;
export type ProbeAdmission =
  | { readonly kind: "defer"; readonly reason: string }
  | { readonly kind: "answer"; readonly reply: Answer }
  | { readonly kind: "ready"; readonly execute: () => Answer };

export type ProbeIdentity =
  | { readonly kind: "known"; readonly key: string }
  | { readonly kind: "unknown"; readonly reason: string };

type Rows = readonly QuotaSampleRow[];
export type ProbeHistory<Binding> =
  | { readonly kind: "none" }
  | { readonly kind: "skip"; readonly note: string }
  | { readonly kind: "append"; readonly publish: (rows: Rows) => void; readonly binding: Binding };

export type ProbeSample =
  | { readonly kind: "manual"; readonly pid: string }
  | { readonly kind: "unverified"; readonly pid: string; readonly text: string }
  | {
      readonly kind: "verified";
      readonly pid: string;
      readonly cfg: Readonly<Record<string, unknown>>;
      readonly result: ProbeRecord;
    };

export type ProbeTarget<Effects> =
  | { readonly kind: "local"; readonly sample: ProbeSample }
  | {
      readonly kind: "live";
      readonly pid: string;
      readonly identity: Extract<ProbeIdentity, { kind: "known" }>;
      readonly run: (io: Effects) => ProbeSample;
    };

type Execution = {
  readonly acts: readonly SampleAct[];
  readonly rows: Rows;
  readonly observed: ReadonlySet<string>;
};

export function collectProbeResults(samples: readonly ProbeSample[]): Execution {
  const acts: SampleAct[] = [];
  const rows: QuotaSampleRow[] = [];
  const observed = new Set<string>();
  for (const sample of samples) {
    const { pid } = sample;
    switch (sample.kind) {
      case "manual":
        observed.add(pid);
        break;
      case "unverified":
        acts.push({ ok: false, text: pid + ": " + sample.text });
        break;
      case "verified":
        observed.add(pid);
        rows.push(...quotaSamples(pid, sample.result));
        acts.push({ ok: true, pid, cfg: sample.cfg, res: sample.result });
        break;
      default:
        sample satisfies never;
    }
  }
  return { acts, rows, observed };
}
