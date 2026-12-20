import type { DagSpec } from "./pipe/entry.ts";

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function strings(value: unknown): boolean {
  return Array.isArray(value) && value.every((item: unknown) => typeof item === "string");
}

function checkStep(step: unknown, index: number): void {
  const label = `DAG step ${index + 1}`;
  if (
    !object(step) ||
    typeof step.id !== "string" ||
    typeof step.operation !== "string" ||
    !step.operation.trim()
  ) {
    throw new Error(`${label} requires a string id and non-empty operation`);
  }
  for (const field of ["after", "outputs"]) {
    if (Object.hasOwn(step, field) && !strings(step[field]))
      throw new Error(`${label}: ${field} must be an array of strings`);
  }
  if ("args" in step && !object(step.args)) throw new Error(`${label}: args must be an object`);
  if ("when" in step && (!object(step.when) || !Object.hasOwn(step.when, "value")))
    throw new Error(`${label}: when must be a guard with a value`);
  if ("for_each" in step && (!object(step.for_each) || !Object.hasOwn(step.for_each, "items")))
    throw new Error(`${label}: for_each must contain items and maxIterations`);
}

export function readDagSpec(value: unknown): DagSpec {
  if (!object(value) || !Array.isArray(value.steps))
    throw new Error("A pipeline spec requires a steps array");
  if ("maxIterations" in value && typeof value.maxIterations !== "number")
    throw new Error("DAG maxIterations must be a number");
  value.steps.forEach(checkStep);
  return value as DagSpec;
}
