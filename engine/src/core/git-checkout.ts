// Apart from review-pack/hermetic-git.ts so the native binary can carry it: it sends git no input.
import process from "node:process";

import { runGit, spawnTextExec, type GitResult } from "./entry.ts";

type GitContext = { cwd: string; env: Readonly<Record<string, string | undefined>> };

/** Pinned for checkout reads: no lazy fetches, transports or optional locks (index refreshes). */
const CHECKOUT_ENV = { GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "", GIT_OPTIONAL_LOCKS: "0" };
/** No replace objects, fsmonitor program or hooks; `-c` outranks every config file and GIT_CONFIG_*. */
const CHECKOUT_PREFIX = [
  "--no-replace-objects",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.hooksPath=/dev/null",
];

/**
 * A git for checkout facts (land-check, gate target). The caller's whole environment and config
 * apply as in Python's `core._git` (`url.*.insteadOf`, `safe.directory`, includes, GIT_DIR);
 * `remaining` is the deadline in milliseconds (0 or less is code 124). Never throws.
 */
export function checkoutGit(
  context: GitContext = { cwd: process.cwd(), env: process.env },
  remaining: () => number = () => Number.POSITIVE_INFINITY,
): (args: readonly string[]) => GitResult {
  const env = { ...context.env, ...CHECKOUT_ENV };
  const options = { cwd: context.cwd, env, keepEnv: Object.keys(env) };
  return (args) =>
    runGit(spawnTextExec, [...CHECKOUT_PREFIX, ...args], { ...options, timeoutMs: remaining() });
}
