export type PullSnapshot = Record<"title" | "body" | "headSha" | "headRef" | "baseRef", string> &
  Record<"number" | "unresolvedThreadCount" | "requeueCount" | "queuedAt", number> &
  Record<"isDraft" | "isFork", boolean> & {
    state: "OPEN" | "CLOSED" | "MERGED";
    labels: readonly string[];
  };

export const DEFAULT_CONFIG = {
  defaultBranch: "main",
  maxBatch: 10,
  urgentMaxBatch: 3,
  maxRequeues: 3,
  maxBisectDepth: 4,
  holdLabels: ["hold", "parked", "on-hold", "do-not-merge"] as readonly string[],
  landLabel: "land",
  urgentLabel: "land-urgent",
  requiredSuites: ["validate", "typescript", "native-engine"] as readonly string[],
};

export type QueueConfig = typeof DEFAULT_CONFIG;

export type AdmittedPull = { pull: PullSnapshot; urgent: boolean; parent: number | undefined };

type Verdict = { number: number; reason: string };

export type AdmissionResult = { admitted: AdmittedPull[] } & Record<
  "waiting" | "ejected",
  Verdict[]
>;

export type Descendant = { number: number; ancestor: number };

export type BatchEntry = { number: number; headSha: string; commitSha: string };

export type ConflictAction = Verdict & { action: "eject" | "defer"; files: string[] };

export type PlannedBatch = Pick<AdmissionResult, "waiting" | "ejected"> &
  Record<"baseSha" | "tipSha", string> & {
    entries: BatchEntry[];
    conflicts: ConflictAction[];
    overCap: number[];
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

export type FailureClass =
  | "infrastructure"
  | "environment"
  | "intermittent-test"
  | "functional-defect";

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
