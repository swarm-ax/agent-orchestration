import { readHealth } from "../../installer/health.ts";
import { defaultCacheDir } from "../../lifecycle-install-command.ts";
import {
  formatDeferHealth,
  readDeferHealth,
  type DeferHealthOptions,
} from "../../slice-router/defer-health.ts";
import type { Env } from "../../slice-router/router.ts";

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

/**
 * Advisory stderr lines when a released (`PROVEN`) command shows degraded native coverage or
 * `"other"` bucket drift in the last 24 h. Returns `""` when healthy or when `engine-calls/` is
 * absent, preserving byte-identical output with Python in tests.
 */
export function deferHealthNote(env: Env, options?: DeferHealthOptions): string {
  try {
    return formatDeferHealth(readDeferHealth(env, options));
  } catch {
    return "";
  }
}
