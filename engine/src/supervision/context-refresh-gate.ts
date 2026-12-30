// A fresh context forgets whatever is not in the capsule, so a refresh is requested only for a
// thread whose live state is settled and whose owner messages are complete, verified and answered.
import { lstatSync } from "node:fs";
import { delimiter, dirname, resolve } from "node:path";

import { loadAssets } from "../core/assets.ts";
import { projectT3 } from "../owner-stream/projector.ts";
import { render } from "../owner-stream/render.ts";
import type { RefreshHost } from "./context-refresh-config.ts";
import { readRegular } from "./plans.ts";
import { supervisionSettings } from "./settings.ts";
import { threadSnapshot, type SnapshotThread } from "./snapshot-command.ts";
import { countersPath, readBytes } from "./stop-hook-counters.ts";

export const SNAPSHOT_TIMEOUT_SECONDS = 8;
const MAX_FEED_BYTES = 8 * 1024 * 1024;
const MAX_STANDING_BYTES = 40 * 1024;
const MAX_FEED_AGE_MS = 300_000;
const STOP_RUN_STATUSES = new Set(["running", "waiting", "idle", "completed"]);
const TERMINAL_CHILD_STATUSES = new Set([
  "idle",
  "completed",
  "failed",
  "interrupted",
  "cancelled",
  "rolled_back",
]);

/**
 * Command tasks block even when awaited, because a queue wait and a running build have
 * the same snapshot shape. Once the contract distinguishes external command waits,
 * extend the kind check here to accept them while still rejecting child-linked tasks.
 */
function isExternalTask(task: SnapshotThread["pendingTasks"][number]): boolean {
  return (
    task.kind === "monitor" &&
    (task.childThreadId === undefined || task.childThreadId === null || task.childThreadId === "")
  );
}

export function canContinue(row: SnapshotThread): boolean {
  return (
    STOP_RUN_STATUSES.has(row.status) &&
    !row.blockedOnWait &&
    !row.waitingForInput &&
    row.children.every((child) => TERMINAL_CHILD_STATUSES.has(String(child.status))) &&
    row.pendingTasks.every(isExternalTask)
  );
}

/** Why the live thread state forbids a refresh, or undefined when it allows one. */
export function rowRefusal(row: SnapshotThread | "unknown"): string | undefined {
  if (row === "unknown")
    return "action: set T3CODE_THREAD_ID and make preferences.supervision.snapshot_command report this thread; live state is unverified, so no context refresh";
  return canContinue(row)
    ? undefined
    : "action: finish the open work first (answer pending input, wait for running children and tasks); no context refresh while the thread is busy or blocked";
}

export function liveRefusal(host: RefreshHost): string | undefined {
  const id = host.env.T3CODE_THREAD_ID?.trim() ?? "";
  const loaded = loadAssets(host.assetsPath, readBytes);
  if (id === "" || !loaded.ok) return rowRefusal("unknown");
  const { snapshot } = supervisionSettings(loaded.assets);
  return rowRefusal(threadSnapshot(snapshot, host.env, id, Date.now, SNAPSHOT_TIMEOUT_SECONDS));
}

type OwnerContext = { text: string } | { action: string };

const FEED_ACTION =
  "action: write all t3_thread_read items of this thread (from position 0, no truncated text) as JSON to a fresh regular file of at most 8 MiB and set AO_CONTEXT_OWNER_STREAM to its path";

function readFeed(path: string): unknown {
  const read = readRegular(path, MAX_FEED_BYTES);
  if ("skip" in read) throw new Error("unreadable");
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(read.bytes)) as unknown;
}

function standingFiles(host: RefreshHost): string[] | undefined {
  const files = (host.env.AO_CONTEXT_STANDING_FILES ?? "")
    .split(delimiter)
    .filter(Boolean)
    .map((file) => resolve(host.cwd, file));
  try {
    return files.every((file) => "bytes" in readRegular(file, MAX_STANDING_BYTES))
      ? files
      : undefined;
  } catch {
    return undefined;
  }
}

/** The rendered owner stream for the capsule, or the reason it cannot be trusted. */
export function ownerContext(
  host: RefreshHost,
  thread: string,
  key: string,
  live: () => string | undefined,
): OwnerContext {
  const busy = live();
  if (busy !== undefined) return { action: busy };
  const source = host.env.AO_CONTEXT_OWNER_STREAM?.trim() ?? "";
  if (source === "") return { action: FEED_ACTION };
  let feed: unknown;
  let modified: number;
  try {
    const path = resolve(host.cwd, source);
    modified = lstatSync(path).mtimeMs;
    feed = readFeed(path);
  } catch {
    // Parse errors quote the input, so nothing from the error is reported.
    return { action: FEED_ACTION };
  }
  if (Date.now() - modified > MAX_FEED_AGE_MS) return { action: FEED_ACTION };
  const projection = projectT3(feed);
  const { completeness, authorship, corrupt, truncated } = projection.quality;
  if (completeness !== "complete" || authorship !== "verified" || corrupt > 0 || truncated > 0)
    return {
      action: `${FEED_ACTION} (got completeness=${completeness} authorship=${authorship} corrupt=${corrupt} truncated=${truncated})`,
    };
  if (projection.session !== thread) return { action: FEED_ACTION };
  if (projection.unanswered !== false)
    return {
      action:
        "action: reply to the latest owner message or pending question first; no context refresh while it is unanswered",
    };
  const standing = standingFiles(host);
  if (standing === undefined)
    return {
      action:
        "action: make every AO_CONTEXT_STANDING_FILES entry a readable regular file of at most 40 KiB",
    };
  const { text } = render({
    entries: projection.entries,
    quality: projection.quality,
    standingFiles: standing,
    handoff: "",
    nowMs: Date.now(),
    stateRoot: dirname(countersPath(host.env, host.home)),
    key,
  });
  return { text };
}
