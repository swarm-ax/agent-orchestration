import { exclusively, readRecord, recordPath, save, type Notice } from "./store.ts";

const INTENT_ERROR =
  "queue notice send intent unavailable; action: check queue-watch status and state permissions";

/** Checks the exact pending ID and writes its intent atomically before contacting T3. */
function recordSendIntent(dir: string, notice: Notice, now: number): boolean {
  const path = recordPath(dir, notice.repo, notice.pr);
  return exclusively(dir, () => {
    const record = readRecord(path);
    const pending = record?.pending.find(({ id }) => id === notice.id);
    if (record === undefined || pending === undefined) return false;
    if (pending.sendIntent !== true) {
      pending.sendIntent = true;
      save(path, record, now);
    }
    return true;
  });
}

export function persistIntents<T extends { notice: Notice }>(
  dir: string,
  entries: T[],
  time: number,
): { ready: T[]; error: string } {
  const ready: T[] = [];
  let error = "";
  for (const entry of entries) {
    try {
      if (recordSendIntent(dir, entry.notice, time)) ready.push(entry);
    } catch {
      error = INTENT_ERROR;
    }
  }
  return { ready, error };
}
