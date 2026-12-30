import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";

import { text, type Flags } from "../../commands-ledger/argv.ts";
import type { LedgerEnv } from "../../commands-ledger/types.ts";
import { ASSETS_ENV } from "../../core/entry.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { deferNow, finish, handled } from "../shared/result.ts";
import { flagStamp, localStamp } from "./clock.ts";
import type { LogAssets } from "./log-assets.ts";
import {
  AppendFailed,
  appendLine,
  appendLocked,
  hostLine,
  ledgerPath,
  prepareHostId,
  requireSafeWriteLock,
  rolledUp,
} from "./store.ts";

export { requireSafeWriteLock };
export { safeAttemptTarget } from "./log-handback-select.ts";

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
  if (given !== "" && text(flags, "--ledger") === "" && (env.env[ASSETS_ENV] ?? "") === "")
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
  const real = ledgerPath(ledger);
  const check = (): void => {
    if (rolledUp(real)) deferNow("rotated ledger segments");
  };
  check();
  return { ledger, real, rotateAt: assets.rotateAt, check };
}

/** A failure after the first byte may have left the row, so it is reported, never deferred. */
function loudly<T>(target: Target, write: () => T): T {
  try {
    return write();
  } catch (error) {
    if (!(error instanceof AppendFailed)) throw error;
    const action = `action: inspect ${target.ledger} before any rerun`;
    return finish(handled(1, [], `error: ${error.message}\n${action}\n`));
  }
}

export function writeWithHost(
  target: Target,
  makeLine: (host: string) => string,
  env: LedgerMutationEnv,
): void {
  loudly(target, () => {
    const line = hostLine(env.env, makeLine);
    appendLine(target.real, line, env.durable !== false, target.check, undefined, target.rotateAt);
  });
}

/** `writeWithHost` unless `logged` finds the row under the writers' lock; false when it did. */
export function writeOnce(
  target: Target,
  makeLine: (host: string) => string,
  env: LedgerMutationEnv,
  logged: () => boolean,
): boolean {
  // A defer leaves the tree as it was, so the ledger is judged before the lock file can be made.
  // Python creates a missing host id before it looks for the duplicate.
  const seen = logged();
  const host = seen ? prepareHostId(env.env) : undefined;
  return loudly(target, () => {
    // The row is built before the lock, as `writeWithHost` builds it: a defer on it makes no lock
    // file. It is built under the lock only if the row found above is gone by then.
    const line = seen ? undefined : hostLine(env.env, makeLine);
    const decide = (): string | (() => string) | undefined => {
      if (!logged()) return line ?? hostLine(env.env, makeLine);
      (host ?? prepareHostId(env.env)).ensure();
      return undefined;
    };
    return appendLocked(target.real, env.durable !== false, decide, target.check, target.rotateAt);
  });
}

export function sealParts(env: LedgerMutationEnv): { key: string; version: string } {
  prepareHostId(env.env);
  if (!VERSION.test(env.skillVersion)) deferNow("skill version needs Python");
  return { key: randomUUID().replaceAll("-", ""), version: env.skillVersion };
}
