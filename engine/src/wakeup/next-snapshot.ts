import type { AmbientProbeScheduler } from "./ambient-probe.ts";
import {
  evaluateCleanLand,
  evaluatePreBriefReview,
  formatDigest,
  type CleanLandDecision,
  type PreBriefReviewDecision,
  type CleanLandInput,
  type PreBriefReviewInput,
} from "./autopilot-edges.ts";
import type { WakeupBatch, WakeupCoalescer, WakeupEvent } from "./coalescer.ts";

export interface NextSnapshotInput<T> {
  readonly planSlug: string;
  readonly nowMs: number;
  readonly events: readonly WakeupEvent[];
  readonly probeKeys: Iterable<string>;
  readonly probeScheduler: AmbientProbeScheduler<T>;
  readonly coalescer: WakeupCoalescer;
  readonly preBriefInput?: PreBriefReviewInput;
  readonly cleanLandInput?: CleanLandInput;
}

export interface NextSnapshot {
  readonly planSlug: string;
  readonly action: "wake" | "wait" | "advisory-execute";
  readonly flushedBatches: WakeupBatch[];
  readonly pendingCount: number;
  readonly refreshKeys: string[];
  readonly preBrief?: PreBriefReviewDecision;
  readonly cleanLand?: CleanLandDecision;
  readonly digest: string;
}

export function evaluateNextSnapshot<T>(input: NextSnapshotInput<T>): NextSnapshot {
  const { planSlug, nowMs, events, probeKeys, probeScheduler, coalescer } = input;
  if (typeof planSlug !== "string" || planSlug.trim().length === 0) {
    throw new TypeError("planSlug must be a non-empty string");
  }
  if (!Number.isFinite(nowMs)) throw new RangeError("nowMs must be finite");
  const flushedBatches: WakeupBatch[] = [];
  for (const event of events) {
    const batch = coalescer.push(event);
    if (batch !== undefined) flushedBatches.push(batch);
  }
  const batch = coalescer.poll(nowMs);
  if (batch !== undefined) flushedBatches.push(batch);
  const refreshKeys = probeScheduler.keysNeedingRefresh(nowMs, probeKeys);
  const preBrief =
    input.preBriefInput === undefined ? undefined : evaluatePreBriefReview(input.preBriefInput);
  const cleanLand =
    input.cleanLandInput === undefined ? undefined : evaluateCleanLand(input.cleanLandInput);
  const action =
    flushedBatches.length > 0 || preBrief?.action === "wake" || cleanLand?.action === "wake"
      ? "wake"
      : cleanLand?.action === "execute"
        ? "advisory-execute"
        : "wait";
  return {
    planSlug,
    action,
    flushedBatches,
    pendingCount: coalescer.pendingCount,
    refreshKeys,
    ...(preBrief === undefined ? {} : { preBrief }),
    ...(cleanLand === undefined ? {} : { cleanLand }),
    digest: formatDigest(
      "next",
      planSlug,
      cleanLand?.action === "execute" ? cleanLand.digest : action,
    ),
  };
}
