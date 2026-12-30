import { lstatSync, type Stats } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";

import { ledgerLines } from "../commands/ledger/reader.ts";
import {
  ledgerCacheDir,
  loadGovernanceArchives,
  persistGovernanceSummaries,
  type PendingReducedWrite,
} from "../host/ledger-cache.ts";
import { parseEntryLine, retention, RETAINED, type Row } from "../host/ledger.ts";
import type { LedgerEnv } from "./types.ts";
type Env = NonNullable<LedgerEnv["env"]>;

/** Whether no other user can re-point or replace what lies under this component. */
function exclusive(info: Stats, uid: number | undefined, gid: number | undefined): boolean {
  if (info.uid !== uid && info.uid !== 0) return false;
  if ((info.mode & 0o1000) !== 0) return true;
  if ((info.mode & 0o002) !== 0) return false;
  return (info.mode & 0o020) === 0 || (info.uid === uid && info.gid === gid);
}

/** Ours to write: no link, no checkout around it, and the nearest existing folder is our own. */
function ownedDestination(dir: string): boolean {
  const uid = process.geteuid?.();
  const gid = process.getegid?.();
  let nearest = true;
  for (let part = dir; ; part = dirname(part)) {
    const info = lstatSync(part, { throwIfNoEntry: false });
    if (info !== undefined) {
      if (!info.isDirectory() || !exclusive(info, uid, gid)) return false;
      if (nearest && info.uid !== uid) return false;
      nearest = false;
      if (lstatSync(join(part, ".git"), { throwIfNoEntry: false }) !== undefined) return false;
    }
    if (part === dirname(part)) return true;
  }
}

export function cacheAllowed(path: string, env: Env): boolean {
  const dir = ledgerCacheDir(env);
  if (dir === undefined || env.AO_LEDGER_CACHE === "0" || env.PYTHONINTMAXSTRDIGITS !== undefined)
    return false;
  const protectedRoots = [
    dirname(path),
    env.AGENT_ORCHESTRATION_ASSETS === undefined
      ? undefined
      : dirname(env.AGENT_ORCHESTRATION_ASSETS),
    env.XDG_CONFIG_HOME,
    env.XDG_STATE_HOME,
  ];
  if (env.HOME !== undefined && env.HOME !== "")
    protectedRoots.push(join(env.HOME, ".config"), join(env.HOME, ".local", "state"));
  if (
    protectedRoots.some(
      (root) =>
        root !== undefined &&
        root !== "" &&
        (dir === resolve(root) || dir.startsWith(resolve(root) + sep)),
    )
  )
    return false;
  try {
    return ownedDestination(dir);
  } catch {
    return false;
  }
}

export function historyRows(path: string, env: Env, accept: (row: Row) => boolean): () => void {
  const retain = retention();
  let pending: readonly PendingReducedWrite[] = [];
  const readArchives = (listed: readonly string[]) => {
    if (listed.length === 0 || !cacheAllowed(path, env)) return undefined;
    const batch = loadGovernanceArchives(listed, env, {
      maxRetainedChars: RETAINED,
      stopOnInvalid: true,
    });
    if (batch.firstMalformed !== null || batch.retainedExceeded) return undefined;
    retain(batch.retainedChars);
    for (const [, row] of batch.entries) accept(row);
    pending = batch.pending;
    return batch.lineCount;
  };
  for (const line of ledgerLines(path, { stable: true, readArchives })) {
    const row = parseEntryLine(
      line.text,
      "skipMalformed",
      undefined,
      basename(line.segment) !== basename(path),
    );
    if (row !== undefined && accept(row)) retain(line.text.length);
  }
  return () => {
    if (pending.length > 0 && cacheAllowed(path, env)) persistGovernanceSummaries(pending, env);
  };
}
