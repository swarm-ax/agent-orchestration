import { randomUUID } from "node:crypto";
import { resolve } from "node:path";

import { text, type Flags } from "../../commands-ledger/argv.ts";
import type { LedgerEnv } from "../../commands-ledger/types.ts";
import { ASSETS_ENV } from "../../core/entry.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { deferNow, finish, handled } from "../shared/result.ts";
import { isAbsent } from "../shared/sandbox.ts";
import { flagStamp, localStamp } from "./clock.ts";
import { AppendFailed, appendLine, hostId } from "./store.ts";

export type LedgerMutationEnv = LedgerEnv & {
  /** The caller's environment: HOME, XDG_STATE_HOME, AO_HOST_ID, the assets variable, GIT_*. */
  env: Readonly<Record<string, string | undefined>>;
  /** `metadata.version` of the installed SKILL.md, or "unknown" when it cannot be read. */
  skillVersion: string;
  /** Wall clock for a row without `--now`. */
  now?: () => Date;
  /** fsync every appended row (default true); Python's direct path never syncs. */
  durable?: boolean;
};

export const REPO = pythonRegex(String.raw`^[A-Za-z0-9][A-Za-z0-9._-]{0,79}\Z`);
const VERSION = pythonRegex(String.raw`^(?:[0-9]+\.[0-9]+\.[0-9]+|unknown)\Z`);

/** The assets file must be absent: a present one carries layout, policy and instance limits. */
export function assetsBeside(env: LedgerMutationEnv): string {
  const assets = resolve(env.cwd, env.assetsPath);
  if (env.assetsPath.startsWith("~") || env.assetsPath.startsWith("//") || !isAbsent(assets))
    deferNow("assets present or unreadable");
  return assets;
}

export function stampOf(flags: Flags, env: LedgerMutationEnv): string {
  const given = text(flags, "--now");
  if (given !== "" && (env.env[ASSETS_ENV] ?? "") === "")
    deferNow("--now without an explicit ledger location");
  if (given !== "") return flagStamp(given);
  // The local wall-clock offset comes from this process's zone, so the caller's `TZ` must match it.
  if (env.env.TZ !== process.env.TZ) deferNow("TZ differs from process TZ");
  return localStamp(env.now?.() ?? new Date());
}

/** One append under the lock; once the first byte may be written a failure is loud, never a defer. */
export function write(real: string, ledger: string, line: string, env: LedgerMutationEnv): void {
  try {
    appendLine(real, line, env.env, env.durable !== false);
  } catch (error) {
    if (!(error instanceof AppendFailed)) throw error;
    finish(handled(1, [], `error: ${error.message}\naction: inspect ${ledger} before any rerun\n`));
  }
}

/** The keys the store adds to every row: host, a fresh idempotency key and the skill version. */
export function sealed(env: LedgerMutationEnv): Record<string, string> {
  const host = hostId(env.env);
  if (!VERSION.test(env.skillVersion)) deferNow("skill version needs Python");
  return {
    host_id: host,
    idempotency_key: randomUUID().replaceAll("-", ""),
    skill_version: env.skillVersion,
  };
}
