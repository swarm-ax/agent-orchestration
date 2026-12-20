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

export interface CleanLandInput extends EdgeGuards {
  readonly verdict?: string;
  readonly blockingFindings?: number;
  readonly followUpFindings?: number;
  readonly ciGreen?: boolean;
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

export function evaluateCleanLand(input: CleanLandInput = {}): CleanLandDecision {
  const reasons = guardReasons(input);
  if (input.verdict !== "clean") reasons.push("verdict must be clean");
  if (input.blockingFindings !== 0) reasons.push("blockingFindings must be zero");
  if (input.followUpFindings !== 0) reasons.push("followUpFindings must be zero");
  if (input.ciGreen !== true) reasons.push("ciGreen must be true");
  if (input.policyAuthorized !== true) reasons.push("policyAuthorized must be true");
  if (input.scopeChanged !== false) reasons.push("scopeChanged must be false");
  if (input.mergeConflicts !== false) reasons.push("mergeConflicts must be false");
  if (reasons.length > 0) return { action: "wake", reasons };
  return {
    action: "execute",
    steps: [...cleanLandSteps],
    digest: formatDigest(
      "clean-land",
      input.ref ?? "",
      input.summary ?? "Clean review and green CI",
    ),
  };
}

function singleLine(value: string): string {
  return value.replaceAll("\r\n", " ").replaceAll("\r", " ").replaceAll("\n", " ").trim();
}

export function formatDigest(edge: string, ref: string, summary: string): string {
  const heading = [singleLine(edge), singleLine(ref)].filter(Boolean).join(" ");
  return [heading, singleLine(summary)].filter(Boolean).join(" — ");
}
