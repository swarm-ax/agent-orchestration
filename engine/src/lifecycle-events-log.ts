import { closeSync, constants, fstatSync, mkdirSync, openSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";

import type { LifecycleEvent } from "./lifecycle-events.ts";

// Durable lifecycle rows written by the hook receiver (W2-17). One NDJSON line per emitted
// event, appended with a single O_APPEND write so concurrent hooks never interleave rows.
// Path: --events-path, else AO_LIFECYCLE_EVENTS_PATH, else
// $XDG_STATE_HOME (absolute, default ~/.local/state)/agent-orchestration/lifecycle/events.ndjson.

function resolveEventsPath(env: NodeJS.ProcessEnv, override?: string): string {
  if (override !== undefined && override.trim() !== "") return override.trim();
  const fromEnv = env.AO_LIFECYCLE_EVENTS_PATH;
  if (fromEnv !== undefined && fromEnv.trim() !== "") return fromEnv.trim();
  const state = env.XDG_STATE_HOME;
  const home = env.HOME !== undefined && env.HOME !== "" ? env.HOME : homedir();
  const root = state !== undefined && isAbsolute(state) ? state : join(home, ".local", "state");
  return join(root, "agent-orchestration", "lifecycle", "events.ndjson");
}

// Never follows a symlink at the log path (ELOOP) and never blocks on a FIFO without a reader.
const APPEND_FLAGS =
  constants.O_WRONLY |
  constants.O_CREAT |
  constants.O_APPEND |
  constants.O_NOFOLLOW |
  constants.O_NONBLOCK;

// Returns null on success, else the error code; callers fail open.
function appendLifecycleRow(path: string, event: LifecycleEvent): string | null {
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const fd = openSync(path, APPEND_FLAGS, 0o600);
    try {
      if (!fstatSync(fd).isFile()) return "not a regular file";
      writeSync(fd, JSON.stringify(event) + "\n");
    } finally {
      closeSync(fd);
    }
    return null;
  } catch (error) {
    const code = error instanceof Error && "code" in error ? error.code : undefined;
    return typeof code === "string" ? code : "append failed";
  }
}

// Appends one emitted event; a failure is reported on stderr and never changes the exit status.
export function logLifecycleRow(event: LifecycleEvent, override?: string): void {
  const failure = appendLifecycleRow(resolveEventsPath(process.env, override), event);
  if (failure !== null) process.stderr.write(`lifecycle: events log append failed (${failure})\n`);
}
