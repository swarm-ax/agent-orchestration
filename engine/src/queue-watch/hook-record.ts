import { lstatSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";

import { replaceFile } from "../installer/files.ts";
import { pythonRegex } from "../parity/regex.ts";
import {
  exclusively,
  newWatch,
  place,
  readRecord,
  recordPath,
  save,
  type Notice,
  type PullRecord,
  type Registration,
  type Watch,
} from "./store.ts";

export { StateBusy } from "./store.ts";

type HookTarget = Pick<Registration, "repo" | "pr" | "thread">;
type HookChange =
  | { kind: "enqueue" | "wait"; wanted: Registration }
  | { kind: "withdraw"; wanted: HookTarget };

/** Snapshot the directory first so even absent → added → removed invalidates a retry. */
export function hookRevision(path: string): string {
  const folder = lstatSync(dirname(path), { throwIfNoEntry: false });
  const file = lstatSync(path, { throwIfNoEntry: false });
  if (file !== undefined) return `file:${file.dev}:${file.ino}:${file.ctimeMs}`;
  return folder === undefined
    ? "no folder"
    : `folder:${folder.dev}:${folder.ino}:${folder.ctimeMs}`;
}

export { recordPath };

function cancelOwn(path: string, record: PullRecord, thread: string, now: number): null {
  const pending = record.pending.filter((notice) => notice.thread !== thread);
  if (record.watch?.thread !== thread && pending.length === record.pending.length) return null;
  if (record.watch?.thread === thread) record.watch = null;
  record.pending = pending;
  save(path, record, now);
  return null;
}

/** Optional hooks use the same record mutation, with an immediate lock attempt. */
export function applyQueueHook(
  dir: string,
  hook: HookChange,
  now: number,
  expected?: string,
): Watch | null {
  const { repo, pr, thread } = hook.wanted;
  const path = recordPath(dir, repo, pr);
  return exclusively(
    dir,
    () => {
      if (expected !== undefined && hookRevision(path) !== expected) return null;
      const record = readRecord(path) ?? { watch: null, pending: [], delivered: [] };
      if (hook.kind === "withdraw") return cancelOwn(path, record, thread, now);
      const held = record.watch;
      if (hook.kind === "wait" && held !== null) {
        if (held.thread !== thread) return null;
        if (held.head === hook.wanted.head) return held;
      }
      const watch = newWatch(dir, hook.wanted);
      place(record, watch);
      save(path, record, now);
      return watch;
    },
    0,
  );
}

const UUID = pythonRegex(String.raw`^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\Z`);

/** A receipt is advisory. Its write never changes the watch or acknowledges a notice. */
export function recordWaitExit(dir: string, watch: Watch, now: number): void {
  const { id, repo, pr, head, thread } = watch;
  if (!UUID.test(id)) return;
  const path = recordPath(dir, repo, pr);
  const matches = (entry: Watch | Notice) =>
    entry.id === id && entry.head === head && entry.thread === thread;
  exclusively(
    dir,
    () => {
      const record = readRecord(path);
      if (record === undefined) return;
      if (!(record.watch !== null && matches(record.watch)) && !record.pending.some(matches))
        return;
      const folder = join(dir, "wait-exited");
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      if (lstatSync(folder).isDirectory() !== true) throw new Error("invalid wait-exited folder");
      const receipt = { id, repo, pr, head, thread, exitedAt: new Date(now).toISOString() };
      replaceFile(folder, `${id}.json`, `${JSON.stringify(receipt)}\n`);
    },
    0,
  );
}
