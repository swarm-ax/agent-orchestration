import { readdirSync } from "node:fs";
import { dirname, resolve } from "node:path";

import { openAssets } from "../../host/assets.ts";
import { printable, utf8Io } from "../../host/text.ts";
import { deferNow, type CommandResult } from "../shared/result.ts";
import { isAbsent } from "../shared/sandbox.ts";
import { checkPolicy, gateIndexExists, requireHost, type Host } from "./host.ts";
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
const hasLedger = (dir: string): boolean =>
  readdirSync(dir).some((name) => name.startsWith("ledger.jsonl"));

/** The host of a plan row edit: `readHost`, plus what only a write depends on. */
export function itemHost(env: PlansEnv): Host {
  utf8Io(env.env);
  const path = resolve(env.cwd, env.assetsPath);
  if (isAbsent(path)) return requireHost(env, { policy: true });
  const { board } = openAssets(env);
  checkPolicy(env);
  if (board.threadIdMax !== undefined && board.threadIdMax !== 200)
    deferNow("board.thread_id_max_chars is not the default");
  return { ...board, assets: true, ledger: hasLedger(dirname(path)) };
}

export type { Host };

/** `itemHost` for `decide`: a gate pass reads and writes `<ledger>.gates.json` under a lock, which is not ported. */
export function decideHost(env: PlansEnv): Host {
  const host = itemHost(env);
  if (gateIndexExists(env)) deferNow("gate index present");
  return host;
}

/**
 * The host of a whole-plan hold or reopen. Python reads nothing but the assets (and, for `policy`,
 * the repository policy) for them, so a host with an assets file needs no empty sandbox.
 */
export function holdHost(env: PlansEnv, policy: boolean): { followups: boolean } {
  utf8Io(env.env);
  if (isAbsent(resolve(env.cwd, env.assetsPath))) {
    requireSandbox(env, policy);
    return { followups: false };
  }
  const { followups } = openAssets(env);
  if (policy) checkPolicy(env);
  return { followups };
}
