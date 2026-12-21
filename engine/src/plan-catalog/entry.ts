export { PlanCatalog } from "./catalog.ts";
export { buildHandoffCapsule, evaluateContextKnee, planCompaction } from "./compaction.ts";
export {
  addThread,
  emptyItem,
  liveThreads,
  mergePlanState,
  nextClock,
  normalizeRelativePath,
  removeThread,
} from "./crdt.ts";
export type { Clock, PlanItem, PlanState } from "./crdt.ts";
export { computeGraphDepth } from "./graph.ts";
export { computeReadyPlan, findOverlaps, lookupByRef, normalizeRef } from "./queries.ts";
export type {
  LookupMatch,
  NormalizedRef,
  OverlapGroup,
  OverlapMode,
  ReadyItem,
} from "./queries.ts";
export type { ProjectionStatus } from "./projection.ts";
