import type {
  FailureClass,
  FailureDecision,
  FailureObservation,
  StepObservation,
} from "./types.ts";

const BACKOFF_MS = 5 * 60_000;
const PRECEDENCE = ["infrastructure", "environment", "intermittent-test"] as const;

function stepClass(step: StepObservation): FailureClass {
  const failed = step.failedTests ?? [];
  if (failed.some((test) => !(step.intermittentTests ?? []).includes(test)))
    return "functional-defect";
  if (step.infrastructure === true || step.conclusion === "cancelled") return "infrastructure";
  if (step.oom === true || step.exitCode === 137) return "environment";
  return failed.length > 0 ? "intermittent-test" : "functional-defect";
}

export function classifyFailure(observation: FailureObservation): FailureDecision {
  const { steps, batchSize, infraRetries, maxInfraRetries = 1, nowMs } = observation;
  const suites = steps.filter((step) => step.role === "suite");
  if (suites.length > 0 && suites.every((step) => step.conclusion === "success"))
    return { action: "pass" };
  const classes = suites
    .filter((step) => step.conclusion !== "success" && step.conclusion !== "skipped")
    .map(stepClass);
  const defect = {
    action: batchSize > 1 ? "bisect" : "eject",
    failureClass: "functional-defect",
  } as const;
  if (classes.includes("functional-defect")) return defect;
  const failureClass = PRECEDENCE.find((name) => classes.includes(name)) ?? "infrastructure";
  if (infraRetries < maxInfraRetries) return { action: "retry-failed-jobs", failureClass };
  if (failureClass === "intermittent-test") return defect;
  return { action: "backoff", failureClass, notBeforeMs: nowMs + BACKOFF_MS };
}

function redactPaths(text: string): string {
  return text.replaceAll(
    /(?<![\w.-])\/(?:home|tmp|github\/workspace|Users|root|__w)\/[^\s'"`()<>[\]]*/gu,
    "<path>",
  );
}

export function formatFailureSummary(
  input: Record<"headSha" | "requestId" | "jobUrl", string> & {
    pr: number;
    lines: readonly string[];
  },
): { dedupeKey: string; body: string } {
  const dedupeKey = `${input.pr}:${input.headSha}:${input.requestId}`;
  const lines = [...new Set(input.lines.map(redactPaths))];
  const body = [`<!-- ao-land-failure: ${dedupeKey} -->`, ...lines, `Job: ${input.jobUrl}`];
  return { dedupeKey, body: body.join("\n") };
}
