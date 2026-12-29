import { lstatSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import type { RetroEnv } from "../../commands-retro/types.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { deferNow } from "../shared/result.ts";
import { isAbsent, realPathOf } from "../shared/sandbox.ts";

/** Variables that steer git, the ledger caches or the engine; the oracle reads them. */
const STEERING = pythonRegex(String.raw`^(?:AO_|ORCH_|GIT_|AGENT_ORCHESTRATION_(?!ASSETS\Z))`);
/** `ledger.jsonl.lock` and `ledger.jsonl.retro.lock` are lock files of earlier releases; nothing
 *  takes them any more. */
const OWN_FILES = new Set([
  "ledger.jsonl",
  "ledger.jsonl.lock",
  "ledger.jsonl.write.lock.sqlite",
  "ledger.jsonl.write.lock.sqlite-journal",
  "ledger.jsonl.retro.lock",
  "ledger.jsonl.retro.lock.sqlite",
  "ledger.jsonl.retro.lock.sqlite-journal",
]);

export type Spot = { dir: string; ledger: string; lock: string };

/** The oracle works from the real working directory, so a link into a checkout counts too. */
function requireNoCheckout(cwd: string): void {
  for (const base of new Set([cwd, realPathOf(cwd)])) {
    for (let dir = base; ; dir = dirname(dir)) {
      if (!isAbsent(join(dir, ".git"))) deferNow("inside a git checkout");
      if (dir === dirname(dir)) break;
    }
    for (const name of ["HEAD", "AGENTS.md", join(".agents", "orchestration.md")])
      if (!isAbsent(join(base, name))) deferNow("checkout policy or bare repository present");
  }
}

function requireRegularOrAbsent(path: string): void {
  if (!isAbsent(path) && !lstatSync(path).isFile()) deferNow("not a regular file");
}

/**
 * Where the oracle looks: no assets file, plans, checkout or repository policy, and next to
 * the assets only a plain `ledger.jsonl` with its lock files. Anything else defers.
 */
export function quietSpot(env: RetroEnv): Spot {
  if (Object.keys(env.env ?? {}).some((key) => STEERING.test(key))) deferNow("steering variable");
  return quietFiles(env);
}

/** Filesystem checks shared by callers that have already checked steering variables. */
function quietFiles(env: RetroEnv): Spot {
  if (env.assetsPath === "" || env.assetsPath.startsWith("~"))
    deferNow("assets path needs expansion");
  const assets = resolve(env.cwd, env.assetsPath);
  if (!isAbsent(assets)) deferNow("assets present or unreadable");
  requireNoCheckout(resolve(env.cwd));
  const dir = dirname(assets);
  if (!isAbsent(dir)) {
    if (!lstatSync(dir).isDirectory()) deferNow("assets directory is a link or file");
    const names = readdirSync(dir);
    if (
      names.some((name) => name === "plans" || (name.startsWith("ledger") && !OWN_FILES.has(name)))
    )
      deferNow("plans or a split ledger present");
  }
  const ledger = join(dir, "ledger.jsonl");
  const lock = realPathOf(ledger) + ".retro.lock.sqlite";
  requireRegularOrAbsent(ledger);
  deferOnUnsafeLock(lock);
  return { dir, ledger, lock };
}

function deferOnUnsafeLock(lock: string): void {
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    const file = lstatSync(lock + suffix, { throwIfNoEntry: false });
    if (file && (!file.isFile() || (file.mode & 0o7777) !== 0o600))
      deferNow("unsafe retro lock or sidecar");
  }
}

export function upstreamLock(env: RetroEnv, assets: string, ledger: string): string {
  if (isAbsent(assets)) return quietFiles(env).lock;
  const lock = realPathOf(ledger) + ".retro.lock.sqlite";
  deferOnUnsafeLock(lock);
  return lock;
}
