export interface ReviewCascadeInput {
  risk: "low" | "medium" | "high";
  catcherVerdict: "clean" | "findings" | "unavailable";
  catcherFamily: string;
  authorFamily: string;
  frontierAvailable: boolean;
}

export type ReviewCascadeDecision =
  | { action: "approve"; canApproveLanding: true }
  | {
      action: "fix-before-frontier" | "escalate-frontier" | "await-frontier";
      canApproveLanding: false;
    };

export function evaluateReviewCascade(input: ReviewCascadeInput): ReviewCascadeDecision {
  if (input.catcherVerdict === "findings") {
    return { action: "fix-before-frontier", canApproveLanding: false };
  }
  if (input.risk === "low" && input.catcherVerdict === "clean") {
    const catcherFamily = input.catcherFamily.trim().toLowerCase();
    const authorFamily = input.authorFamily.trim().toLowerCase();
    if (catcherFamily && authorFamily && catcherFamily !== authorFamily) {
      return { action: "approve", canApproveLanding: true };
    }
  }
  return {
    action:
      input.risk === "low" && !input.frontierAvailable ? "await-frontier" : "escalate-frontier",
    canApproveLanding: false,
  };
}
