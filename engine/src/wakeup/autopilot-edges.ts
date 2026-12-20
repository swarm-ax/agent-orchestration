type EdgeMode = "on" | "off";

interface EdgeGuards {
  readonly mode?: EdgeMode;
  readonly hasHold?: boolean;
  readonly hasPause?: boolean;
  readonly ambiguous?: boolean;
}

export interface PreBriefReviewInput extends EdgeGuards {
  readonly handbackReady?: boolean;
}

type MergeQueueMode = "before-enqueue" | "in-queue";
type CiState = "green" | "pending" | "failing";

export interface CleanLandInput extends EdgeGuards {
  readonly verdict?: string;
  readonly blockingFindings?: number;
  readonly followUpFindings?: number;
  readonly ciGreen?: boolean;
  readonly ciState?: CiState;
  readonly mergeQueueMode?: MergeQueueMode;
  readonly crossFamilyVerified?: boolean;
  readonly policyAuthorized?: boolean;
  readonly scopeChanged?: boolean;
  readonly mergeConflicts?: boolean;
  readonly ref?: string;
  readonly summary?: string;
}

const preBriefSteps = ["handback", "scope", "review-pack", "select --role reviewer"] as const;
const cleanLandSteps = ["review-round", "land-check", "complete", "item-update", "retire"] as const;

export type PreBriefReviewDecision =
  | { action: "run"; steps: typeof preBriefSteps; reasons: readonly [] }
  | { action: "wake"; steps: readonly []; reasons: readonly string[] };

export type CleanLandDecision =
  | { action: "execute"; steps: typeof cleanLandSteps; digest: string }
  | { action: "wake"; reasons: readonly string[] };

function guardReasons(input: EdgeGuards): string[] {
  const reasons: string[] = [];
  if (input.mode !== "on") reasons.push("mode must be on");
  if (input.hasHold !== false) reasons.push("hasHold must be false");
  if (input.hasPause !== false) reasons.push("hasPause must be false");
  if (input.ambiguous !== false) reasons.push("ambiguous must be false");
  return reasons;
}

export function evaluatePreBriefReview(input: PreBriefReviewInput = {}): PreBriefReviewDecision {
  const reasons = guardReasons(input);
  if (input.handbackReady !== true) reasons.push("handbackReady must be true");
  if (reasons.length > 0) return { action: "wake", steps: [], reasons };
  return { action: "run", steps: [...preBriefSteps], reasons: [] };
}

function ciReasons(input: CleanLandInput): string[] {
  const reasons: string[] = [];
  const mergeQueueMode: string | undefined = input.mergeQueueMode;
  if (
    mergeQueueMode !== undefined &&
    mergeQueueMode !== "before-enqueue" &&
    mergeQueueMode !== "in-queue"
  ) {
    reasons.push("mergeQueueMode must be before-enqueue or in-queue");
  }
  const ciState: string | undefined = input.ciState;
  if (
    ciState !== undefined &&
    ciState !== "green" &&
    ciState !== "pending" &&
    ciState !== "failing"
  ) {
    reasons.push("ciState must be green, pending, or failing");
  } else if (ciState === "failing") {
    reasons.push("ci must not be failing");
  } else if (ciState === "green" && input.ciGreen === false) {
    reasons.push("ciState contradicts ciGreen");
  } else if (mergeQueueMode === "in-queue") {
    const allowed = ciState === "pending" || ciState === "green";
    if (!allowed) reasons.push("ci must be green or pending in merge queue");
  } else {
    if (ciState === "pending" && input.ciGreen === true) {
      reasons.push("ciState contradicts ciGreen");
    } else {
      const allowed = ciState === "green" || input.ciGreen === true;
      if (!allowed) reasons.push("ciGreen must be true");
    }
  }
  return reasons;
}

function cleanLandSummary(input: CleanLandInput): string {
  if (input.summary !== undefined) return input.summary;
  const followUpCount = input.followUpFindings ?? 0;
  if (followUpCount > 0) {
    return `Clean review (${followUpCount} follow-up${followUpCount === 1 ? "" : "s"}) and CI eligible`;
  }
  if (input.ciState === "pending" || (input.ciState !== "green" && input.ciGreen !== true)) {
    return "Clean review and pending CI in merge queue";
  }
  return "Clean review and green CI";
}

export function evaluateCleanLand(input: CleanLandInput = {}): CleanLandDecision {
  const reasons = [...guardReasons(input), ...ciReasons(input)];
  if (input.verdict !== "clean") reasons.push("verdict must be clean");
  if (input.blockingFindings !== 0) reasons.push("blockingFindings must be zero");
  if (
    typeof input.followUpFindings !== "number" ||
    !Number.isSafeInteger(input.followUpFindings) ||
    input.followUpFindings < 0
  ) {
    reasons.push("followUpFindings must be a non-negative integer");
  }
  if (input.crossFamilyVerified !== true) reasons.push("crossFamilyVerified must be true");
  if (input.policyAuthorized !== true) reasons.push("policyAuthorized must be true");
  if (input.scopeChanged !== false) reasons.push("scopeChanged must be false");
  if (input.mergeConflicts !== false) reasons.push("mergeConflicts must be false");
  if (reasons.length > 0) return { action: "wake", reasons };
  return {
    action: "execute",
    steps: [...cleanLandSteps],
    digest: formatDigest("clean-land", input.ref ?? "", cleanLandSummary(input)),
  };
}

function singleLine(value: string): string {
  return value.replaceAll("\r\n", " ").replaceAll("\r", " ").replaceAll("\n", " ").trim();
}

export function formatDigest(edge: string, ref: string, summary: string): string {
  const heading = [singleLine(edge), singleLine(ref)].filter(Boolean).join(" ");
  return [heading, singleLine(summary)].filter(Boolean).join(" — ");
}
