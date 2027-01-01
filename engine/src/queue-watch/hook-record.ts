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
export type ExitWatch = Pick<Watch, "repo" | "pr" | "thread" | "id" | "head">;
type ExitOutcome = "closed" | "head-changed" | "dequeued" | "merged";
type HookChange =
  | { kind: "enqueue"; wanted: Registration }
  | { kind: "wait"; wanted: Registration; previous: Watch | null }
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

export { readWatch, recordPath } from "./store.ts";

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
      if (hook.kind === "wait") {
        if (held !== null && held.thread !== thread) return null;
        if (held !== null && held.head === hook.wanted.head) return held;
        if (
          hook.previous?.head === hook.wanted.head &&
          (held !== null || !wasDequeued(record, hook.previous.id))
        )
          return null;
      }
      const watch = newWatch(dir, hook.wanted);
      if (hook.kind === "enqueue") {
        record.watch = watch;
        record.pending = [];
      } else {
        place(record, watch);
      }
      save(path, record, now);
      return watch;
    },
    0,
  );
}

function wasDequeued(record: PullRecord | undefined, id: string): boolean {
  const departed = (notice: Notice) => notice.id === id && notice.outcome === "dequeued";
  return (
    record?.pending.some(departed) === true ||
    record?.delivered.some(({ notice }) => departed(notice)) === true
  );
}

export function hasWaitDeparture(dir: string, { repo, pr, id }: ExitWatch): boolean {
  return wasDequeued(readRecord(recordPath(dir, repo, pr)), id);
}

/** Pin the identity before the forge read. Record replacement is atomic. */
export function findWaitWatch(
  dir: string,
  { repo, pr, thread }: HookTarget,
): ExitWatch | undefined {
  const record = readRecord(recordPath(dir, repo, pr));
  const observed = record?.watch ?? record?.pending.at(-1);
  return observed?.thread === thread ? observed : undefined;
}

const UUID = pythonRegex(String.raw`^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\Z`);

/** A receipt is advisory. Its write never changes the watch or acknowledges a notice. */
export function recordWaitExit(
  dir: string,
  watch: ExitWatch,
  outcome: ExitOutcome,
  now: number,
): void {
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
      if (
        !(record.watch !== null && matches(record.watch)) &&
        !record.pending.some((notice) => matches(notice) && notice.outcome === outcome)
      )
        return;
      const folder = join(dir, "wait-exited");
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      if (lstatSync(folder).isDirectory() !== true) throw new Error("invalid wait-exited folder");
      const receipt = {
        id,
        repo,
        pr,
        head,
        thread,
        outcome,
        exitedAt: new Date(now).toISOString(),
      };
      replaceFile(folder, `${id}.${outcome}.json`, `${JSON.stringify(receipt)}\n`);
    },
    0,
  );
}
