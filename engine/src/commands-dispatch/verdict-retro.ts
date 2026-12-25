import { Buffer } from "node:buffer";
import { realpathSync } from "node:fs";

import { nodeLocks } from "../commands/landing/forge/node-locks.ts";
import { pySplit } from "../commands/landing/forge/state-files.ts";
import { repoAliases, repoKey } from "../commands/landing/identity.ts";
import type { YamlMap } from "../core/entry.ts";
import { cleanRef } from "../projection/clean-ref.ts";
import type { LedgerEntry } from "./dispatch-ledger.ts";
import { deferNow } from "./result.ts";

const RETRO_EVENTS: readonly string[] = ["dispatch", "dispatch-exempt", "dispatch-hold"];
const pause = new Int32Array(new SharedArrayBuffer(4));
const sleep = (seconds: number): void => void Atomics.wait(pause, 0, 0, seconds * 1000);

function retroLockPath(real: string): string {
  const lock = `${real}.retro.lock.sqlite`;
  if (Buffer.byteLength(lock) > 504 || Buffer.byteLength(pySplit(lock)[1]) > 255 - 8)
    deferNow("retro lock path too long");
  return lock;
}

export function underRetroLock<T>(real: string, work: () => T): T {
  return nodeLocks({ sleep }).lock(retroLockPath(real), work);
}

export function checkRetroEntries(
  entries: readonly LedgerEntry[],
  ledger: string,
  repo: string,
  ref: string,
  assets: YamlMap,
): void {
  retroLockPath(realpathSync.native(ledger));
  const key = repoKey(repo);
  const retroRepo = repoAliases(assets).get(key) ?? key;
  const target = cleanRef(ref);
  for (const { row } of entries) {
    if (
      typeof row.event === "string" &&
      RETRO_EVENTS.includes(row.event) &&
      row.repo === retroRepo &&
      row.ref === target &&
      (Boolean(row.reservation_state) || row.event === "dispatch-hold")
    )
      deferNow("retro dispatch reservation needs Python");
  }
}
