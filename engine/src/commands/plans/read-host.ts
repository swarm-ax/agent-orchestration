import { readdirSync } from "node:fs";
import { dirname, resolve } from "node:path";

import { isWholeDecimal, preference } from "../../core/assets.ts";
import { openAssets } from "../../host/assets.ts";
import { printable, utf8Io } from "../../host/text.ts";
import { deferNow, type CommandResult } from "../shared/result.ts";
import { isAbsent } from "../shared/sandbox.ts";
import {
  checkPolicy,
  defaultHost,
  FORGE_DEFAULTS,
  itemGateLedger,
  requireHost,
  type Host,
} from "./host.ts";
import { forgeRepo } from "./plan-fields.ts";
import { requireSandbox, type PlansEnv } from "./plan-file.ts";

export type ReadHost = Pick<Host, "prefixes" | "folded">;

export const show = (env: PlansEnv, lines: readonly string[]): CommandResult => ({
  status: "handled",
  exitCode: 0,
  stdout: printable(lines.map((line) => line + "\n").join(""), env.env),
  stderr: "",
});

/** `requireHost` for a form that only reads: an existing assets file goes through the host layer. */
export function readHost(env: PlansEnv): ReadHost {
  utf8Io(env.env);
  if (isAbsent(resolve(env.cwd, env.assetsPath))) return requireHost(env, { policy: true });
  const { board } = openAssets(env);
  checkPolicy(env);
  return board;
}

/** Any `ledger.jsonl*` beside the assets file: done transitions read it for the retro advisory. */
function hasLedger(dir: string): boolean {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return deferNow("assets directory unreadable");
  }
  return names.some((name) => name.startsWith("ledger.jsonl"));
}

/** The host of a plan row edit: `readHost`, plus what only a write depends on. */
export function itemHost(env: PlansEnv): Host & { gateLedger: string | undefined } {
  utf8Io(env.env);
  const path = resolve(env.cwd, env.assetsPath);
  const gateLedger = itemGateLedger(env, path);
  if (isAbsent(path))
    return { ...requireHost(env, { policy: true, indexed: gateLedger !== undefined }), gateLedger };
  const { board, raw } = openAssets(env);
  checkPolicy(env);
  if (board.threadIdMax !== undefined && board.threadIdMax !== 200)
    deferNow("board.thread_id_max_chars is not the default");
  // `_board_options` keeps a default repo only when it names a forge repo (only text can).
  const named = preference(raw, "board.default_repo");
  const batch = preference(raw, "board.forge_batch_size");
  return {
    ...board,
    gateLedger,
    assets: true,
    ledger: hasLedger(dirname(path)),
    defaultRepo: typeof named === "string" ? forgeRepo(named) : undefined,
    forgeBatch: batch === undefined ? FORGE_DEFAULTS.forgeBatch : undefined,
  };
}

export type { Host };

export type SyncHost = Pick<Host, "prefixes" | "folded" | "unblocks" | "defaultRepo"> & {
  readonly forge: { ttlSeconds: number; batchSize: number; timeoutSeconds: number };
};

/** Host options for `item sync`: board prefixes, default repo and forge cache settings. */
export function syncHost(env: PlansEnv): SyncHost {
  utf8Io(env.env);
  if (isAbsent(resolve(env.cwd, env.assetsPath))) {
    checkPolicy(env);
    return { ...defaultHost(), forge: { ttlSeconds: 1800, batchSize: 100, timeoutSeconds: 10 } };
  }
  const { board, raw } = openAssets(env, false, true);
  checkPolicy(env);
  if (board.threadIdMax !== undefined && board.threadIdMax !== 200)
    deferNow("board.thread_id_max_chars is not the default");
  const named = preference(raw, "board.default_repo");
  const boardMap = preference(raw, "board");
  const n = (k: string, min: number, d: number) => {
    const v = preference(raw, `board.${k}`);
    if (boardMap instanceof Map && isWholeDecimal(boardMap, k)) return d;
    return typeof v === "number" && Number.isInteger(v) && v >= min && v <= 2 ** 31 - 1 ? v : d;
  };
  const forge = {
    ttlSeconds: n("forge_cache_ttl_seconds", 0, 1800),
    batchSize: n("forge_batch_size", 1, 100),
    timeoutSeconds: n("forge_timeout_seconds", 1, 10),
  };
  return { ...board, defaultRepo: typeof named === "string" ? forgeRepo(named) : undefined, forge };
}

/**
 * The host of a whole-plan hold or reopen. Python reads nothing but the assets (and, for `policy`,
 * the repository policy) for them, so a host with an assets file needs no empty sandbox.
 */
export function holdHost(
  env: PlansEnv,
  policy: boolean,
): ReturnType<typeof openAssets> | undefined {
  utf8Io(env.env);
  if (isAbsent(resolve(env.cwd, env.assetsPath))) {
    requireSandbox(env, policy);
    return undefined;
  }
  const assets = openAssets(env, false, true);
  if (policy) checkPolicy(env);
  return assets;
}
