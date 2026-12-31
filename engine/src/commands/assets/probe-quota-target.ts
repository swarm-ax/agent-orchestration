import { spawnSync } from "node:child_process";
import { lstatSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

import { hostIdPath, resolveLedgerDir } from "../ledger/host-dir.ts";
import { requirePlainLock } from "../ledger/lock-probe.ts";
import { SIDECARS } from "../shared/lock-db.ts";
import { deferNow } from "../shared/result.ts";
import { callerPath, type Env } from "./probe-live-args.ts";

// Closing a raw descriptor here could drop a sibling's POSIX locks. Inspect the header
// in a child before SQLite can create WAL sidecars, including in the standalone binary.
export function checkWriter(lock: string): void {
  const info = lstatSync(lock, { throwIfNoEntry: false });
  if (SIDECARS.some((s) => lstatSync(lock + s, { throwIfNoEntry: false }) !== undefined))
    deferNow("ledger lock needs Python");
  if (!info) return;
  requirePlainLock(lock);
  const header = spawnSync("/usr/bin/head", ["-c", "20", lock], { env: {}, timeout: 5000 });
  if (header.status !== 0 || header.stdout[18] !== 1 || header.stdout[19] !== 1)
    deferNow("ledger lock is damaged or busy");
  try {
    const db = new DatabaseSync(pathToFileURL(lock).href + "?mode=rw", { timeout: 0 });
    try {
      const current = lstatSync(lock);
      if (info.ino !== current.ino || info.dev !== current.dev) deferNow("ledger lock changed");
      db.exec("BEGIN IMMEDIATE");
      const rows = db.prepare("SELECT id FROM guard").all();
      if (
        db.prepare("PRAGMA user_version").get()?.user_version !== 1 ||
        rows.length !== 1 ||
        rows[0]?.id !== 1
      )
        deferNow("ledger lock is damaged or busy");
    } finally {
      db.close();
    }
  } catch {
    deferNow("ledger lock is damaged or busy");
  }
}
export function hostEnv(env: Env, cwd: string): Env {
  if ((env.AO_HOST_ID ?? "") !== "") return { AO_HOST_ID: env.AO_HOST_ID };
  const xdg = env.XDG_STATE_HOME;
  return xdg !== undefined && xdg !== ""
    ? { XDG_STATE_HOME: callerPath(cwd, xdg) }
    : { HOME: env.HOME };
}
export function checkHost(env: Env, real: string): void {
  if ((env.AO_HOST_ID ?? "") !== "") return;
  const path = hostIdPath(env);
  const { realDir } = resolveLedgerDir(dirname(path));
  const host = join(realDir, "host-id");
  for (const name of [host, host + ".lock"]) {
    const info = lstatSync(name, { throwIfNoEntry: false });
    if (name === real || (info && (!info.isFile() || info.nlink !== 1)))
      deferNow("host id needs Python");
  }
}
