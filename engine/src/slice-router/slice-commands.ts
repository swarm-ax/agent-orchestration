export const SLICE_A_COMMANDS = [
  "classify",
  "surface",
  "policy",
  "severity",
  "select",
  "defer",
  "escalate",
  "dispatch-check",
  "launch",
] as const;
export type SliceACommand = (typeof SLICE_A_COMMANDS)[number];

export const SLICE_B_COMMANDS = ["scope", "review-round"] as const;
export type SliceBCommand = (typeof SLICE_B_COMMANDS)[number];

export const SLICE_C_COMMANDS = [
  "plan",
  "item",
  "decide",
  "pause",
  "resume",
  "plan-check",
  "log",
  "history",
  "report",
  "ledger-check",
  "handback",
  "digest",
  "board",
  "tick",
  "snapshot",
  "retro-check",
  "backlog",
  "usage",
  "check",
  "operator-turn",
  "prod-check",
  "status",
  "exhaust",
  "failure",
  "followups",
  "probe",
  "worktrees",
  "land-check",
] as const;
export type SliceCCommand = (typeof SLICE_C_COMMANDS)[number];
