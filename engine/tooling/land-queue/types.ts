export type PrCheckDecision = { kind: "pass" | "wait" | "eject"; reason: string };

export type PullSnapshot = Record<"title" | "body" | "headSha" | "headRef" | "baseRef", string> &
  Record<"number" | "unresolvedThreadCount" | "requeueCount" | "queuedAt", number> &
  Record<"isDraft" | "isFork", boolean> & {
    state: "OPEN" | "CLOSED" | "MERGED";
    labels: readonly string[];
    prCheckDecision?: PrCheckDecision;
  };

export const DEFAULT_CONFIG = {
  defaultBranch: "main",
  maxBatch: 10,
  urgentMaxBatch: 8,
  maxRequeues: 3,
  maxBisectDepth: 5,
  holdLabels: ["hold", "parked", "on-hold", "do-not-merge"] as readonly string[],
  landLabel: "land",
  urgentLabel: "land-urgent",
  requiredSuites: [
    "validate",
    "typescript-unit",
    "typescript",
    "native-engine",
  ] as readonly string[],
  // Judged like a required suite when it runs; a skipped one blocks nothing.
  optionalSuites: ["engine-build"] as readonly string[],
};

export type QueueConfig = typeof DEFAULT_CONFIG;

export function requireInt(name: string, value: number, min: number): number {
  if (Number.isSafeInteger(value) && value >= min) return value;
  throw new RangeError(`invalid ${name}: ${value}`);
}

export type AdmittedPull = { pull: PullSnapshot; urgent: boolean; parent: number | undefined };

type Verdict = { number: number; reason: string };
type Verdicts = Record<"waiting" | "ejected", Verdict[]>;

export type AdmissionResult = Verdicts & { admitted: AdmittedPull[] };

export type Descendant = { number: number; ancestor: number };

export type BatchEntry = { number: number; headSha: string; commitSha: string };

export type ConflictAction = Verdict & { action: "eject" | "defer" | "carried"; files: string[] };

export type PlannedBatch = Verdicts &
  Record<"baseSha" | "tipSha" | "mergeTipSha", string> & {
    entries: BatchEntry[];
    conflicts: ConflictAction[];
    notes: string[];
    overCap: number[];
    deferredByUrgent: number[];
  };

export type StepObservation = Partial<Record<"oom" | "infrastructure", boolean>> &
  Partial<Record<"failedTests" | "intermittentTests", readonly string[]>> & {
    suite: string;
    role: "suite" | "artifact-upload";
    conclusion: "success" | "failure" | "cancelled" | "timed_out" | "skipped";
    exitCode?: number;
  };

export type FailureObservation = Record<"batchSize" | "infraRetries" | "nowMs", number> & {
  steps: readonly StepObservation[];
  maxInfraRetries?: number;
  requiredSuites?: readonly string[];
};

type Retryable = "infrastructure" | "environment" | "intermittent-test";
export type FailureClass = Retryable | "functional-defect";

export type FailureDecision =
  | { action: "pass" }
  | { action: "retry-failed-jobs"; failureClass: FailureClass }
  | { action: "backoff"; failureClass: FailureClass; notBeforeMs: number }
  | { action: "bisect" | "eject"; failureClass: "functional-defect" };

export type BisectStep =
  | { kind: "empty-batch" }
  | { kind: "eject-single" | "depth-exceeded"; entries: readonly BatchEntry[] }
  | {
      kind: "probe";
      prefix: readonly BatchEntry[];
      probeCommitSha: string;
      suffix: readonly BatchEntry[];
      nextDepth: number;
    };

export type BisectOutcome = { nextEntries: readonly BatchEntry[]; nextDepth: number } & (
  | { kind: "land-prefix-and-bisect-suffix"; landCommitSha: string; landed: readonly BatchEntry[] }
  | {
      kind: "bisect-prefix-keep-suffix";
      keptInQueue: readonly BatchEntry[];
      culprit: number | undefined;
      cascaded: Descendant[];
    }
);

/** What the queue knows about the engine of its candidate; empty strings for what it does not. */
export type Prebuilt = Record<"sourceHash" | "artifact" | "digest", string> & {
  /** The candidate's content cannot be hashed: it is split or ejected, never certified. */
  defect?: boolean;
};

export function isBackoffWakeTitle(title: string | undefined): boolean {
  return title?.startsWith("ao-land-queue-backoff ") === true;
}
