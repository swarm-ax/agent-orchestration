export { default } from "node:child_process";
export { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
export type {
  ChildProcess,
  ChildProcessByStdio,
  SpawnOptions,
  SpawnSyncReturns,
} from "node:child_process";

export { tmpdir } from "node:os";

// Last-resort ceiling for child processes in tests.
export const PROCESS_HANG_TIMEOUT_MS = 120_000;
