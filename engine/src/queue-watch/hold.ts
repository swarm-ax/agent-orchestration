import type { decideNotice } from "./notice-decision.ts";

export type NoticeDecision = ReturnType<typeof decideNotice>;
type ActionableReason = Exclude<
  Extract<NoticeDecision, { action: "hold" }>["reason"],
  "disabled" | "batch" | "listener"
>;

export const HOLD_ADVICE: Record<ActionableReason, readonly [string, string]> = {
  clock: ["invalid notice time", "check the queue-watch host clock"],
  forge: ["PR state unverified", "check the PR in GitHub"],
  identity: ["queue visit identity missing", "check the PR with your PR-watch tool"],
  question: ["pending T3 question", "answer the pending T3 question"],
  schema: ["unsupported T3 state format", "check that T3 and orch versions are compatible"],
  "snapshot-unreadable": [
    "T3 state unreadable",
    "check that T3 is running and its state is readable",
  ],
  "target-missing": ["T3 thread missing", "check the watch's target thread in T3"],
};

export type NoticeHold = { reason: ActionableReason; since: number };

export const isActionableHold = (reason: unknown): reason is ActionableReason =>
  typeof reason === "string" && Object.hasOwn(HOLD_ADVICE, reason);

export const isHoldTime = (time: number): boolean =>
  Number.isSafeInteger(time) && Math.abs(time) <= 8.64e15;
