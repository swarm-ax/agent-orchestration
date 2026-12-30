import { spawnSync } from "node:child_process";

import type { YamlMap } from "../../core/entry.ts";
import { effectiveAssets } from "../../host/harness-view.ts";
import { openThread } from "../../host/thread.ts";
import type { HostInput } from "../../host/types.ts";
import { casefold } from "../../plan-catalog/states.ts";
import { aliasRepo, repoAliases } from "../landing/identity.ts";
import { pyJoin, pyNormpath } from "../shared/paths.ts";
import { checkoutRoot, readSurfaceAssets } from "./io.ts";
import { deferNow, type SelectionEnv } from "./types.ts";

const keepGitEnv = ["GIT_*"];

export function surfaceLocation(
  scope: HostInput,
  root: string,
): { cwd: string; env: HostInput["env"]; keepGitEnv: readonly string[] } {
  return { cwd: root, env: scope.env, keepGitEnv };
}

export function surfaceInputs(
  env: SelectionEnv,
  path: string,
): { scope: HostInput; root: string; raw: { map: YamlMap; text: string }; prefs: YamlMap } {
  const vars = env.env ?? process.env;
  const literal = pyJoin(env.cwd, path);
  const scope: HostInput = { cwd: env.cwd, assetsPath: pyNormpath(literal), env: vars };
  const root = checkoutRoot(env.cwd, vars, keepGitEnv);
  // Python opens the literal path but computes the default ledger from its lexical abspath.
  const raw = readSurfaceAssets(literal);
  const prefs = effectiveAssets(raw.map, openThread(scope).harness).assets;
  return { scope, root, raw, prefs };
}

function foldedAliases(prefs: YamlMap): ReadonlyMap<string, string> {
  const folded = new Map<string, string>();
  repoAliases(prefs).forEach((name, alias) => {
    folded.set(casefold(alias), casefold(name));
  });
  return folded;
}

export function otherRepository(
  repo: string,
  current: string | undefined,
  rawAssets: YamlMap,
): boolean {
  if (current === undefined) return false;
  const aliases = foldedAliases(rawAssets);
  const resolveRepo = (raw: string): string | null => aliasRepo(casefold(raw), aliases);
  return resolveRepo(repo) !== resolveRepo(current);
}

/** The worker's own TZ is unrelated to the request. POSIX date uses the caller's TZ via libc. */
export function callerStamp(env: HostInput["env"]): string {
  const dateEnv: Record<string, string> = {};
  if (env.TZ !== undefined) dateEnv.TZ = env.TZ;
  if (env.TZDIR !== undefined) dateEnv.TZDIR = env.TZDIR;
  const date = spawnSync("/bin/date", ["+%Y-%m-%dT%H:%M:%S%z"], {
    env: dateEnv,
    encoding: "utf8",
    timeout: 1000,
  });
  if (date.status !== 0) deferNow("the time zone needs Python");
  const stamp = date.stdout.trim();
  return stamp.slice(0, -2) + ":" + stamp.slice(-2);
}
