import { DEFAULT_CONFIG } from "./types.ts";
import type * as T from "./types.ts";

const BACKOFF_MS = 5 * 60_000;
const PRECEDENCE = ["infrastructure", "environment", "intermittent-test"] as const;

function stepClass(step: T.StepObservation): T.FailureClass {
  const failed = step.failedTests ?? [];
  const intermittent = step.intermittentTests ?? [];
  const named = failed.length + intermittent.length > 0;
  if (step.infrastructure === true || step.conclusion === "cancelled") return "infrastructure";
  if (!named && (step.oom === true || step.exitCode === 137)) return "environment";
  const known = named && failed.every((test) => intermittent.includes(test));
  return known ? "intermittent-test" : "functional-defect";
}

export function classifyFailure(observation: T.FailureObservation): T.FailureDecision {
  const { steps, batchSize, infraRetries, maxInfraRetries = 1, nowMs } = observation;
  const suites = steps.filter((step) => step.role === "suite");
  const required = observation.requiredSuites ?? DEFAULT_CONFIG.requiredSuites;
  const complete = required.every((name) => suites.some((step) => step.suite === name));
  if (complete && suites.length > 0 && suites.every((step) => step.conclusion === "success"))
    return { action: "pass" };
  const classes = suites
    .filter((step) => step.conclusion !== "success" && step.conclusion !== "skipped")
    .map(stepClass);
  if (!complete) classes.push("infrastructure");
  const unexplained = classes.length > 0 ? "functional-defect" : "infrastructure";
  const failureClass = PRECEDENCE.find((name) => classes.includes(name)) ?? unexplained;
  const action = batchSize > 1 ? "bisect" : "eject";
  const defect = { action, failureClass: "functional-defect" } as const;
  if (failureClass === "functional-defect") return defect;
  if (infraRetries < maxInfraRetries) return { action: "retry-failed-jobs", failureClass };
  if (failureClass === "intermittent-test") return defect;
  return { action: "backoff", failureClass, notBeforeMs: nowMs + BACKOFF_MS };
}

const UNC = String.raw`(?:\\\\|(?<!:\/?)\/\/)[^\\/\s'"\x60]+[\\/]`;
const ROOT = String.raw`(?:\/(?:home|tmp|Users|github|var|private|etc|runner|workspace|root|__w)\/|[A-Za-z]:[\\/]|${UNC})`;
const PATHS = new RegExp(
  String.raw`(["'\x60])(?:file://(?:\/(?=[A-Za-z]:))?)?${ROOT}(?:(?!\1).)*\1|(?<![\w.-])${ROOT}[^\s'"\x60()<>[\]]*`,
  "gu",
);

export function formatFailureSummary(
  input: Record<"headSha" | "requestId" | "jobUrl", string> & {
    pr: number;
    lines: readonly string[];
  },
): { dedupeKey: string; body: string } {
  const dedupeKey = `${input.pr}:${input.headSha}:${input.requestId}`;
  const lines = [...new Set(input.lines.map((line) => line.replaceAll(PATHS, "$1<path>$1")))];
  const body = [`<!-- ao-land-failure: ${dedupeKey} -->`, ...lines, `Job: ${input.jobUrl}`];
  return { dedupeKey, body: body.join("\n") };
}
