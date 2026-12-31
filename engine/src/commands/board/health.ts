import { dirname, resolve } from "node:path";

import type { AssetsView } from "../../host/types.ts";
import { readHealth } from "../../installer/health.ts";
import { defaultCacheDir } from "../../lifecycle-install-command.ts";
import { heldNoticeLine } from "../../queue-watch/held-health.ts";
import { checkoutRoot } from "../selection/io.ts";
import type { Plan, StatePrefixes } from "./board-plans.ts";
import type { Children } from "./board-view.ts";
import { childHealth, checkoutPolicy } from "./child-health.ts";
import type { BoardEnv } from "./sandbox.ts";

/**
 * One stderr line about the native engine install, only when `<cache>/native.health.json` is a
 * real, valid record. `orch.py board` never prints it, so a host without the record (or one that
 * cannot resolve its cache directory) gets exactly the oracle's output. The record's fields are
 * validated enums, a version and a target: nothing from the file is echoed unchecked.
 */
function installNote(env: NodeJS.ProcessEnv): string {
  try {
    const health = readHealth(defaultCacheDir(env));
    if (health === undefined) return "";
    const reason = health.reason ?? "none";
    return `note: native engine ${health.status}: engine=${health.engine} reason=${reason} version=${health.version} target=${health.target}\n`;
  } catch {
    return "";
  }
}

export function healthNote(env: NodeJS.ProcessEnv, structured: boolean): string {
  const held = heldNoticeLine(env, Date.now());
  return (structured ? "" : installNote(env)) + (held === "" ? "" : held + "\n");
}

export function boundChildHealth(
  env: BoardEnv,
  assets: AssetsView | undefined,
  policy: ReturnType<typeof checkoutPolicy>,
  full: boolean,
): (
  records: readonly Plan[],
  mine: string | undefined,
  folded: StatePrefixes | undefined,
  now: string,
) => ReturnType<typeof childHealth> {
  const assetsFile = resolve(env.cwd, env.assetsPath);
  return (records, mine, folded, now) => {
    const root = () => checkoutRoot(env.cwd, env.env);
    const evidence = () => ({ now, dir: dirname(assetsFile), assetsFile, root: root(), full });
    return childHealth(records, mine, { assets, policy, folded, evidence });
  };
}

export function boardChildHealth(
  env: BoardEnv,
  assets: AssetsView | undefined,
  mine: string,
  full: boolean,
): Children {
  return (records, folded, now) => {
    const check = boundChildHealth(env, assets, checkoutPolicy(env.cwd, env.env), full);
    return check(records, mine, folded, now);
  };
}
