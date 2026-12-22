// The lease module's public surface: what the lease projection and the `B6` admission check import.
export {
  globsMayOverlap,
  normalizeGlob,
  overlapping,
  prefixesMayOverlap,
  staticPrefix,
} from "./glob-overlap.ts";
