/**
 * Set while the engine answers without Python (#618 LA-2). The identity readers then pass over what
 * only the retired identity layer read. With Python allowed nothing here changes a decision.
 */
let active = false;

export const withoutPython = (): boolean => active;

/** Whether `preferences.review.repo_transfers` is configured; without Python an empty map moves nothing. */
export const transfersSet = (value: unknown): boolean =>
  value !== undefined && !(active && value instanceof Map && value.size === 0);

/** Names a local plan defer's reason; the plan's label no longer reaches any message. */
export function localPlan(reason: string, _label: unknown): string {
  return reason;
}

/** Runs one synchronous dispatch without Python. */
export function runWithoutPython<T>(work: () => T): T {
  active = true;
  try {
    return work();
  } finally {
    active = false;
  }
}
