import { lstatSync, readdirSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";

import { isAbsent, requireNoAssetsOrLedger } from "../commands/shared/sandbox.ts";
import { pythonRegex } from "../parity/regex.ts";
import { deferNow, type RetroEnv } from "./types.ts";

/** Variables that steer git, the ledger caches or the engine; the oracle reads them. */
const STEERING = pythonRegex(String.raw`^(?:AO_|ORCH_|GIT_|AGENT_ORCHESTRATION_(?!ASSETS\Z))`);

export function requireNoSteering(
  env: RetroEnv["env"],
  allow: ReadonlySet<string> = new Set(),
): void {
  if (Object.keys(env ?? {}).some((key) => !allow.has(key) && STEERING.test(key)))
    deferNow("steering variable");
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

function hasParentSegment(path: string): boolean {
  return path.replaceAll("\\", "/").split("/").includes("..");
}

/** Ensure an overridden `--ledger` path and any rotated sibling files are absent. */
export function requireNoLedgerOverride(cwd: string, ledgerPath: string): void {
  if (ledgerPath === "" || ledgerPath.startsWith("~")) deferNow("ledger path needs expansion");
  if (hasParentSegment(ledgerPath)) deferNow("ledger path contains parent segment");
  const full = resolve(cwd, ledgerPath);
  if (!isAbsent(full)) deferNow("ledger present or unreadable");
  const dir = dirname(full);
  if (isAbsent(dir)) return;
  if (!lstatSync(dir).isDirectory()) deferNow("ledger directory is a link or file");
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return deferNow("ledger directory unreadable");
  }
  const stem = basename(full);
  if (names.some((name) => name === stem || name.startsWith(`${stem}.`)))
    deferNow("ledger or segment present");
}

/** Ensure optional `--assets` and `--plans-dir` overrides point to absent paths. */
export function requireNoPathOverrides(
  cwd: string,
  assetsPath: string | undefined,
  plansDir: string | undefined,
): void {
  if (assetsPath !== undefined) {
    if (assetsPath === "" || assetsPath.startsWith("~")) deferNow("assets path needs expansion");
    if (hasParentSegment(assetsPath)) deferNow("assets path contains parent segment");
    requireNoAssetsOrLedger(resolve(cwd, assetsPath));
  }
  if (plansDir !== undefined) {
    if (plansDir === "" || plansDir.startsWith("~")) deferNow("plans path needs expansion");
    if (hasParentSegment(plansDir)) deferNow("plans path contains parent segment");
    if (!isAbsent(resolve(cwd, plansDir))) deferNow("plans directory present or unreadable");
  }
}

/**
 * Check an explicit `--repo-dir`: missing/non-directory refuses, an empty directory passes, and
 * symlinks to directories, unreadable paths, checkouts, or `~` paths defer.
 */
export function checkRepoDir(cwd: string, repoDir: string): "missing" | "empty" {
  if (repoDir === "" || repoDir.startsWith("~")) deferNow("repo-dir needs expansion");
  if (repoDir.split("/").includes("..")) deferNow("repo-dir has parent traversal");
  const full = resolve(cwd, repoDir);
  let lstat: ReturnType<typeof lstatSync>;
  try {
    lstat = lstatSync(full);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return "missing";
    return deferNow("repo-dir unreadable");
  }
  if (lstat.isSymbolicLink()) {
    try {
      if (!statSync(full).isDirectory()) return "missing";
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") return "missing";
      return deferNow("repo-dir unreadable");
    }
    return deferNow("repo-dir is a symlink");
  }
  if (!lstat.isDirectory()) return "missing";
  let actual: string;
  let expected: string;
  try {
    actual = realpathSync.native(full);
    expected = isAbsolute(repoDir) ? full : join(realpathSync.native(cwd), relative(cwd, full));
  } catch {
    return deferNow("repo-dir unreadable");
  }
  if (actual !== expected) deferNow("repo-dir traverses a symlink");
  if (full !== resolve(cwd)) requireNoCheckout(full);
  return "empty";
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
