import * as fs from "node:fs";
import { basename, isAbsolute, join } from "node:path";

import { writeStaged } from "../../installer/files.ts";

export const statusEnv = "AO_INTERNAL_WORKTREE_OWNERSHIP_STATUS";
export const statusPrefix = "ownership-check-";

const actions = {
  "swarmready-contract": "set AO_SWARMREADY_BIN to a released swarmready with ownership v1",
  plans: "fix the plans named by orch worktrees ownership --repo-dir DIR --json",
  ledger: "fix the ledger named by orch worktrees ownership --repo-dir DIR --json",
  sessions: "fix AO_WORKTREES_SESSIONS_COMMAND or the supplied --sessions-file",
} as const;
export type OwnershipSource = keyof typeof actions;

/** The consumer discards producer stderr. Only fixed status codes cross this private channel. */
export function recordOwnershipStatus(env: NodeJS.ProcessEnv, failed: OwnershipSource[]): void {
  const path = env[statusEnv];
  if (path === undefined || !isAbsolute(path) || !basename(path).startsWith(statusPrefix)) return;
  try {
    const dir = fs.lstatSync(path);
    if (!dir.isDirectory() || dir.uid !== process.getuid?.() || (dir.mode & 0o777) !== 0o700)
      return;
    for (const code of failed.length === 0 ? ["ok"] : failed) {
      try {
        writeStaged(join(path, code), "", 0o600);
      } catch {
        // A revalidation can report the same code; it is already recorded.
      }
    }
  } catch {
    // A missing diagnostic directory cannot change the ownership document.
  }
}

export function ownershipFailure(path: string, rejected: boolean): string | undefined {
  let codes: string[] = [];
  try {
    codes = fs.readdirSync(path);
  } catch {
    // A missing diagnostic directory is equivalent to a missing completion marker.
  }
  const failed = (Object.keys(actions) as OwnershipSource[]).filter((id) => codes.includes(id));
  if (failed.length > 0)
    return (
      "ownership check failed: " +
      failed.map((id) => `${id} (${actions[id]})`).join(", ") +
      "; rerun"
    );
  if (!rejected) return undefined;
  const detail = codes.includes("ok")
    ? "swarmready rejected the ownership snapshot or it expired"
    : "ownership command did not report completion (failed to start, exited early or timed out)";
  return `${detail}; run orch worktrees ownership --repo-dir DIR --json with the same options`;
}
