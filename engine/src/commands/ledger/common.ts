import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";

import { text, type Flags } from "../../commands-ledger/argv.ts";
import type { LedgerEnv } from "../../commands-ledger/types.ts";
import { ASSETS_ENV } from "../../core/entry.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { deferNow, finish, handled } from "../shared/result.ts";
import { flagStamp, localStamp } from "./clock.ts";
import type { LogAssets } from "./log-assets.ts";
import { AppendFailed, appendLine, hostId, ledgerPath, rotated } from "./store.ts";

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

const VERSION = pythonRegex(String.raw`^(?:[0-9]+\.[0-9]+\.[0-9]+|unknown)\Z`);

export function stampOf(flags: Flags, env: LedgerMutationEnv): string {
  const given = text(flags, "--now");
  if (given !== "" && (env.env[ASSETS_ENV] ?? "") === "")
    deferNow("--now without an explicit ledger location");
  if (given !== "") return flagStamp(given);
  // The local wall-clock offset comes from this process's zone, so the caller's `TZ` must match it.
  if (env.env.TZ !== process.env.TZ) deferNow("TZ differs from process TZ");
  return localStamp(env.now?.() ?? new Date());
}

/**
 * The ledger beside the assets file, and its real path once it passed the pre-write checks. Only a
 * `plain` run (`--repo` and every class given, no assets file) still writes beside rotated segments.
 */
export function ledgerBeside(assets: LogAssets, plain: boolean): { ledger: string; real: string } {
  const ledger = join(dirname(assets.path), "ledger.jsonl");
  const real = ledgerPath(ledger);
  if ((!plain || assets.present) && rotated(real)) deferNow("rotated ledger segments");
  return { ledger, real };
}

/** One append under the lock; once the first byte may be written a failure is loud, never a defer. */
export function write(real: string, ledger: string, line: string, env: LedgerMutationEnv): void {
  try {
    appendLine(real, line, env.durable !== false);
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
