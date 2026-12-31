import type { PyJson, PyObject } from "../commands/landing/forge/py-json.ts";

export function receiptScores(
  breakdown: Map<string, PyObject>,
  reasons: Map<string, number>,
): { scores: PyObject; mask: PyObject } {
  // Natively a map of a narrower value type does not lift into a row's.
  const scores = new Map<string, PyJson>();
  for (const [rung, score] of Array.from(breakdown)) scores.set(rung, score);
  const mask = new Map<string, PyJson>();
  for (const [reason, count] of Array.from(reasons)) mask.set(reason, count);
  return { scores, mask };
}
