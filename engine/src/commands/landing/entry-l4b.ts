// Slice L4b public entrypoint: the final-review cap state machine and version comparison (Part of #617).
export * from "./cap-state.ts";
export { checkCapRebase, selectedReview } from "./cap-update.ts";
export { droppedBaseMerge } from "./replay-probe.ts";
export * from "./version-observation.ts";
