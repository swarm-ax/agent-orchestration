// Public exports for AC-16d2 probe sample merging (#618).
export { matchSampleGroups, preserveProviderLock } from "./probe-sample-match.ts";
export type { MatchOptions, ProbeThresholds } from "./probe-sample-match.ts";
export { mergeAccountSample, mergeGroupSample } from "./probe-sample-merge.ts";
export type { ProbeMergeOptions, ProbeMergeResult } from "./probe-sample-merge.ts";
