// B7a P6a: `_hold_review_findings` (`orch_landing_check.py`) and #1716 v2 linked-issue findings
// (`linkedFindings` with `linked` and `foreign`; approved difference: an eligible `--resolves`
// clears an issue finding). Buffers output so any `Defer` is silent before writes or lockfiles.
import {
  holdAction,
  linkedFindings,
  type Finding,
  type Recorded,
} from "../review/linked-findings.ts";
import type { ReviewOptions } from "../review/outcome.ts";
import { truthy, type Row } from "../review/projection.ts";
import { Defer } from "../review/report-text.ts";
import { resolutionTarget, type Independence } from "../review/resolutions.ts";
import { optStr, type LandArgs } from "./command.ts";
import { HOLD, hold, type LandingStop } from "./stop.ts";

const CAP = 20;
const FALLBACK = "hold landing; follow review-round for the findings on this range";

type Range = readonly [string | null, string];
export type RecoveryCommand = { readonly text: string; readonly steps?: readonly string[] };
export type FindingsHold = {
  readonly kind: "hold";
  readonly stop: LandingStop;
  readonly lines: readonly string[];
  readonly ignoredLinked?: readonly Finding[];
};
export interface HoldFindingsInput {
  readonly a: LandArgs;
  readonly blocked: readonly Row[];
  readonly inherited: readonly Row[];
  readonly capRecovery: string | null;
  readonly current: Range;
  readonly verified: readonly Row[];
  readonly options: ReviewOptions;
  readonly full: boolean;
  readonly chainPlan: unknown;
  readonly rebasedResolutionAction: (
    cur: readonly [string, string],
    rows: readonly Row[],
  ) => string;
  readonly recoveryCommands: (req: {
    readonly rows: readonly Row[];
    readonly fix: boolean;
    readonly current?: Range;
    readonly verified?: readonly Row[];
    readonly options?: ReviewOptions;
  }) => readonly RecoveryCommand[];
  readonly reviewAdvisory?: (action: string, steps: readonly string[]) => void;
}
export interface LinkedGateInput {
  readonly a: LandArgs;
  readonly head: string;
  readonly options: ReviewOptions;
  readonly pr: readonly Recorded[];
  readonly issues: readonly Recorded[];
  readonly foreign?: (finding: Recorded) => boolean;
  readonly independence?: Independence;
  readonly fixCommand?: (runs: readonly string[]) => string;
}
export type LinkedGateResult =
  | { readonly kind: "clear"; readonly ignoredLinked: readonly Finding[] }
  | FindingsHold;

function shownText(value: unknown, limit: number): string {
  if (typeof value !== "string") throw new Defer("non-string finding label");
  const chars = Array.from(value);
  return chars.length <= limit ? value : `${chars.slice(0, limit - 1).join("")}…`;
}
function dirtyTarget(inherited: readonly Row[]): readonly [string, string] | null {
  for (const row of inherited) {
    if (row.dirty === false || !truthy(row._landing_target)) continue;
    const t = row._landing_target;
    if (!Array.isArray(t) || t.length !== 2 || typeof t[0] !== "string" || typeof t[1] !== "string")
      throw new Defer("invalid _landing_target shape");
    return [t[0], t[1]];
  }
  return null;
}
function findingLines(input: HoldFindingsInput): string[] {
  const seen = new Set<Row>(input.inherited);
  const id = (r: Row) => shownText(truthy(r.run_id) ? r.run_id : "unrecorded", 100);
  const raw = [
    ...input.inherited.map(
      (r) => `review findings: ${id(r)} on ${shownText(r.base, 100)}..${shownText(r.head, 100)}`,
    ),
    ...input.blocked.filter((r) => !seen.has(r)).map((r) => `review findings: ${id(r)}`),
  ];
  return input.full || raw.length <= CAP
    ? raw
    : [...raw.slice(0, CAP), `… ${raw.length - CAP} more (rerun with --full)`];
}
function findingsAction(input: HoldFindingsInput, cmds: readonly RecoveryCommand[]): string {
  const joined = cmds.map((c) => c.text).join("; then ");
  if (input.blocked.length > 0)
    return `${FALLBACK}; fix the findings and re-review the delta${cmds.length > 0 ? `; record with ${joined}` : ""}`;
  if (cmds.length === 0) return FALLBACK;
  const dirty = dirtyTarget(input.inherited);
  const lead =
    dirty !== null
      ? `${HOLD}review the committed range ${dirty[0]}..${dirty[1]}; current evidence is from a dirty tree; record with `
      : `${HOLD}${cmds.some((c) => (c.steps?.length ?? 0) > 0) ? "" : "verify the listed fixes and record each review with "}`;
  return lead + joined;
}

/** `_hold_review_findings` (orch_landing_check.py); buffers lines so `Defer` stays silent. */
export function holdReviewFindings(input: HoldFindingsInput): FindingsHold {
  const lines = findingLines(input);
  const stopWith = (action: string): FindingsHold => ({
    kind: "hold",
    stop: hold("review-findings", action),
    lines,
  });
  if (input.capRecovery !== null && input.capRecovery !== "")
    return stopWith(HOLD + input.capRecovery);
  const [base, head] = input.current;
  const rebased =
    input.blocked.length > 0 &&
    input.inherited.length === 0 &&
    base !== null &&
    base !== "" &&
    head !== "" &&
    input.blocked.every((r) => r.base !== base && resolutionTarget(r));
  if (rebased) return stopWith(HOLD + input.rebasedResolutionAction([base, head], input.blocked));
  const cmds = input.recoveryCommands(
    input.blocked.length > 0
      ? { rows: input.blocked, fix: true }
      : {
          rows: input.inherited,
          fix: false,
          current: input.current,
          verified: input.verified,
          options: input.options,
        },
  );
  const action = findingsAction(input, cmds);
  const advise = input.reviewAdvisory;
  if (cmds.length > 0 && (input.a.plan === true || input.chainPlan === "advisory") && advise)
    advise(
      action,
      cmds.flatMap((c) => ((c.steps?.length ?? 0) > 0 ? (c.steps ?? []) : [c.text])),
    );
  return stopWith(action);
}
/** #1716 v2 linked-issue findings gate: only eligible `--resolves` or `foreign` proof clears a finding. */
export function landingLinkedFindings(input: LinkedGateInput): LinkedGateResult {
  const base = optStr(input.a, "base")?.toLowerCase() ?? null;
  const verdict = linkedFindings(
    {
      pr: input.pr,
      issues: input.issues,
      landing: { base, head: input.head },
      options: input.options,
      ...(input.independence === undefined ? {} : { independence: input.independence }),
    },
    input.foreign,
  );
  const held = holdAction(verdict, input.fixCommand);
  return held === undefined
    ? { kind: "clear", ignoredLinked: verdict.ignored }
    : {
        kind: "hold",
        stop: hold("review-findings", held.action),
        lines: held.lines,
        ignoredLinked: verdict.ignored,
      };
}
