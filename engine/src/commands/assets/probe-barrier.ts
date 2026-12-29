import { noteHandlerError } from "../shared/handler-error.ts";
import { deferralReason, finishedResult, type CommandResult } from "../shared/result.ts";
import type { SampleAct } from "./probe-live-args.ts";
import { quotaSamples, type ProbeRecord, type QuotaSampleRow } from "./probe-sample-helpers.ts";

type Answer = Extract<CommandResult, { status: "handled" }>;
type ProbeAdmission =
  | { readonly kind: "defer"; readonly reason: string }
  | { readonly kind: "answer"; readonly reply: Answer }
  | { readonly kind: "ready"; readonly execute: () => Answer };

type ProbeIdentity =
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
      readonly windowKeyOrders?: readonly (readonly string[])[];
    };

export type ProbeTarget =
  | { readonly kind: "local"; readonly sample: ProbeSample }
  | {
      readonly kind: "live";
      readonly pid: string;
      readonly identity: Extract<ProbeIdentity, { kind: "known" }>;
      readonly run: () => ProbeSample;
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
        acts.push({
          ok: true,
          pid,
          cfg: sample.cfg,
          res: sample.result,
          ...(sample.windowKeyOrders === undefined
            ? {}
            : { windowKeyOrders: sample.windowKeyOrders }),
        });
        break;
      default:
        sample satisfies never;
        throw new Error("unexpected probe result");
    }
  }
  return { acts, rows, observed };
}

type State = "available" | "consumed";
const transitions = {
  available: { consume: "consumed" },
  consumed: { consume: null },
} as const satisfies Record<State, Record<"consume", State | null>>;

class ProbeConsumed extends Error {
  readonly code = "illegal-transition";
  readonly state = "consumed";
  readonly event = "consume";
}

export function readyProbe(
  path: string,
  live: boolean,
  run: (mark: (phase: string) => void) => CommandResult,
): Extract<ProbeAdmission, { kind: "ready" }> {
  let state: State = "available";
  return {
    kind: "ready",
    execute() {
      const next = transitions[state].consume;
      if (next === null) throw new ProbeConsumed("probe already consumed");
      state = next;
      let phase = "sampling providers";
      try {
        const reply = run((value) => {
          phase = value;
        });
        if (reply.status === "handled") return reply;
      } catch (error) {
        const reply = finishedResult(error);
        if (reply?.status === "handled") return reply;
        if (deferralReason(error) === undefined) noteHandlerError(error);
      }
      return {
        status: "handled",
        exitCode: 1,
        stdout: `error: probe stopped while ${phase}\naction: inspect ${path} and quota history${live ? " and provider accounts" : ""} before manually retrying probe\n`,
        stderr: "",
      };
    },
  };
}
