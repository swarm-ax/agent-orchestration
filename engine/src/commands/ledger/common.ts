import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";

import { text, type Flags } from "../../commands-ledger/argv.ts";
import type { LedgerEnv } from "../../commands-ledger/types.ts";
import { ASSETS_ENV } from "../../core/entry.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { deferNow, finish, handled } from "../shared/result.ts";
import { flagStamp, localStamp } from "./clock.ts";
import type { LogAssets } from "./log-assets.ts";
import { AppendFailed, appendLine, hostId, ledgerPath, rolledUp } from "./store.ts";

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

/** Where a row goes; `check` defers beside a rollup. */
export type Target = { ledger: string; real: string; rotateAt: number; check: () => void };

/**
 * The ledger beside the assets file, once it passed the pre-write checks. No run writes beside a
 * rollup, not even a plain one, which reads nothing back.
 */
export function ledgerBeside(assets: LogAssets, _plain: boolean): Target {
  return ledgerAt(assets, join(dirname(assets.path), "ledger.jsonl"));
}

/** `ledger` with the same pre-write checks; the storage settings are still the assets'. */
export function ledgerAt(assets: LogAssets, ledger: string): Target {
  const real = ledgerPath(ledger, true);
  const check = (): void => {
    if (rolledUp(real)) deferNow("rotated ledger segments");
  };
  check();
  return { ledger, real, rotateAt: assets.rotateAt, check };
}

/**
 * One append under the lock, after `check` ran again there: the layout may have changed while this
 * writer waited. A full ledger rotates there first. Once the first byte may be written a failure is loud, never a defer.
 */
export function write(target: Target, line: string, env: LedgerMutationEnv): void {
  try {
    const { real, check, rotateAt } = target;
    appendLine(real, line, env.durable !== false, check, undefined, rotateAt);
  } catch (error) {
    if (!(error instanceof AppendFailed)) throw error;
    const action = `action: inspect ${target.ledger} before any rerun`;
    finish(handled(1, [], `error: ${error.message}\n${action}\n`));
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
