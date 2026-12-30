/**
 * Set while the engine answers without Python (#618 LA-2). The identity readers then pass over what
 * only the retired identity layer read, and note the local plan a hold should name. With Python
 * allowed nothing here changes a decision.
 */
let active = false;
let plan: string | undefined;

export const withoutPython = (): boolean => active;

/** Whether `preferences.review.repo_transfers` is configured; without Python an empty map moves nothing. */
export const transfersSet = (value: unknown): boolean =>
  value !== undefined && !(active && value instanceof Map && value.size === 0);

/** Notes the local plan behind the defer that follows; returns `reason` unchanged. */
export function localPlan(reason: string, label: unknown): string {
  if (active) plan = typeof label === "string" ? label : "";
  return reason;
}

/** Runs one synchronous dispatch without Python; `plan` is the label noted, `""` when unknown. */
export function runWithoutPython<T>(work: () => T): { result: T; plan: string | undefined } {
  [active, plan] = [true, undefined];
  try {
    const result = work();
    return { result, plan };
  } finally {
    [active, plan] = [false, undefined];
  }
}
