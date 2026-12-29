import { inspectService } from "./health.ts";
import { HOLD_ADVICE, type NoticeHold } from "./hold.ts";
import { stateDir, type Env } from "./state-dir.ts";
import { readRecords, type PullRecord } from "./store.ts";

function summary(records: readonly PullRecord[]): string {
  let count = 0;
  let oldest = Infinity;
  const reasons: NoticeHold["reason"][] = [];
  for (const { pending } of records) {
    for (const { held } of pending) {
      if (held === undefined) continue;
      count++;
      oldest = Math.min(oldest, held.since);
      if (!reasons.includes(held.reason)) reasons.push(held.reason);
    }
  }
  if (count === 0) return "";
  const advice = reasons.toSorted().map((reason) => HOLD_ADVICE[reason]);
  const why = advice.map(([reason]) => reason).join(", ");
  const action = advice.map(([, remedy]) => remedy).join(" and ");
  return `queue-watch: ${count} ${count === 1 ? "notice" : "notices"} held since ${new Date(oldest).toISOString()}; ${why}; action: ${action}`;
}

/** Read-only advisory for T3 callers. Status can reuse the records it already listed. */
export function heldNoticeLine(env: Env, now: number, records?: readonly PullRecord[]): string {
  if ((env["T3CODE_THREAD_ID"] ?? "").trim() === "") return "";
  const dir = stateDir(env);
  if (dir === undefined) return "";
  try {
    const available =
      records ?? readRecords(dir).flatMap(({ record }) => (record === undefined ? [] : [record]));
    const line = summary(available);
    return line !== "" && inspectService(dir, now).active ? line : "";
  } catch {
    return "";
  }
}
