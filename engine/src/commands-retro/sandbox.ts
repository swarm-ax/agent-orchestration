import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

import { pythonRegex } from "../parity/regex.ts";
import { deferNow, type RetroEnv } from "./types.ts";

/** Only a clean ENOENT proves absence: a dangling link, ENOTDIR or an unreadable path is not. */
export function isAbsent(path: string): boolean {
  try {
    lstatSync(path);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}

/** Variables that steer git, the ledger caches or the engine; the oracle reads them. */
const STEERING = pythonRegex(String.raw`^(?:AO_|ORCH_|GIT_|AGENT_ORCHESTRATION_(?!ASSETS\Z))`);

/**
 * The oracle reads assets.yaml, the plans directory, the ledger (and its segments) next to it,
 * the checkout policy and git state before it decides anything. Only a sandbox where none of
 * them exists has one fixed outcome, so anything present, linked or unreadable defers.
 */
export function requireEmptySandbox(env: RetroEnv): void {
  if (Object.keys(env.env ?? {}).some((key) => STEERING.test(key))) deferNow("steering variable");
  if (env.assetsPath === "" || env.assetsPath.startsWith("~"))
    deferNow("assets path needs expansion");
  const assets = resolve(env.cwd, env.assetsPath);
  if (!isAbsent(assets)) deferNow("assets present or unreadable");
  requireNoLedger(dirname(assets));
  requireNoCheckout(resolve(env.cwd));
}

function requireNoLedger(home: string): void {
  if (isAbsent(home)) return;
  if (!lstatSync(home).isDirectory()) deferNow("assets directory is a link or file");
  let names: string[];
  try {
    names = readdirSync(home);
  } catch {
    return deferNow("assets directory unreadable");
  }
  if (names.some((name) => name === "plans" || name.startsWith("ledger")))
    deferNow("plans or ledger present");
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
