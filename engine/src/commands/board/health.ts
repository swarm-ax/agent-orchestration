import type { AssetsView } from "../../host/types.ts";
import { readHealth } from "../../installer/health.ts";
import { defaultCacheDir } from "../../lifecycle-install-command.ts";
import type { Plan, StatePrefixes } from "./board-plans.ts";
import { childHealth, checkoutPolicy } from "./child-health.ts";
import type { BoardEnv } from "./sandbox.ts";

/**
 * One stderr line about the native engine install, only when `<cache>/native.health.json` is a
 * real, valid record. `orch.py board` never prints it, so a host without the record (or one that
 * cannot resolve its cache directory) gets exactly the oracle's output. The record's fields are
 * validated enums, a version and a target: nothing from the file is echoed unchecked.
 */
export function healthNote(env: NodeJS.ProcessEnv): string {
  try {
    const health = readHealth(defaultCacheDir(env));
    if (health === undefined) return "";
    const reason = health.reason ?? "none";
    return `note: native engine ${health.status}: engine=${health.engine} reason=${reason} version=${health.version} target=${health.target}\n`;
  } catch {
    return "";
  }
}

/** `board --mine`'s child-health check, bound to the call's assets and repository policy. */
export function boardChildHealth(
  env: BoardEnv,
  assets: AssetsView | undefined,
  mine: string,
): (planRecords: readonly Plan[], folded: StatePrefixes | undefined) => void {
  return (planRecords: readonly Plan[], folded: StatePrefixes | undefined) => {
    const policy = assets === undefined ? undefined : checkoutPolicy(env.cwd, env.env);
    childHealth(planRecords, mine, { assets, policy, folded });
  };
}
