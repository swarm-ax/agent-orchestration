import { lstatSync } from "node:fs";
import { dirname, join } from "node:path";

import { hostIdPath, resolveLedgerDir } from "../ledger/host-dir.ts";
import { unsafeLock } from "../shared/lock-db.ts";
import { deferNow } from "../shared/result.ts";
import { callerPath, type Env } from "./probe-live-args.ts";

// Only the publishing writer acquires SQLite and spends its normal contention budget.
export function checkWriter(lock: string): void {
  if (unsafeLock(lock)) deferNow("ledger lock needs Python");
}
export function hostEnv(env: Env, cwd: string): Env {
  if ((env.AO_HOST_ID ?? "") !== "") return { AO_HOST_ID: env.AO_HOST_ID };
  const xdg = env.XDG_STATE_HOME;
  return xdg !== undefined && xdg !== ""
    ? { XDG_STATE_HOME: callerPath(cwd, xdg) }
    : { HOME: env.HOME === undefined ? undefined : callerPath(cwd, env.HOME || "/") };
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
