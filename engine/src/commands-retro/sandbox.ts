import { realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

import { isAbsent, requireNoAssetsOrLedger } from "../commands/shared/sandbox.ts";
import { pythonRegex } from "../parity/regex.ts";
import { deferNow, type RetroEnv } from "./types.ts";

/** Variables that steer git, the ledger caches or the engine; the oracle reads them. */
const STEERING = pythonRegex(String.raw`^(?:AO_|ORCH_|GIT_|AGENT_ORCHESTRATION_(?!ASSETS\Z))`);

export function requireNoSteering(env: RetroEnv["env"]): void {
  if (Object.keys(env ?? {}).some((key) => STEERING.test(key))) deferNow("steering variable");
}

/**
 * The oracle reads assets.yaml, the plans directory, the ledger (and its segments) next to it,
 * the checkout policy and git state before it decides anything. Only a sandbox where none of
 * them exists has one fixed outcome, so anything present, linked or unreadable defers.
 */
export function requireEmptySandbox(env: RetroEnv): void {
  requireNoSteering(env.env);
  if (env.assetsPath === "" || env.assetsPath.startsWith("~"))
    deferNow("assets path needs expansion");
  requireNoAssetsOrLedger(resolve(env.cwd, env.assetsPath));
  requireNoCheckout(resolve(env.cwd));
}

/** No git work tree, bare repository or checkout policy: the oracle then names the repo by directory. */
function requireNoCheckout(cwd: string): void {
  for (let dir = cwd; ; dir = dirname(dir)) {
    if (!isAbsent(join(dir, ".git"))) deferNow("inside a git checkout");
    if (dir === dirname(dir)) break;
  }
  for (const name of ["HEAD", "AGENTS.md", join(".agents", "orchestration.md")])
    if (!isAbsent(join(cwd, name))) deferNow("checkout policy or bare repository present");
}

/** Python `os.path.realpath` of a path whose tail does not exist yet. */
export function realPathOf(path: string): string {
  const tail: string[] = [];
  let head = resolve(path);
  while (isAbsent(head) && head !== dirname(head)) {
    tail.unshift(basename(head));
    head = dirname(head);
  }
  try {
    return join(realpathSync.native(head), ...tail);
  } catch {
    return deferNow("path cannot be resolved");
  }
}
