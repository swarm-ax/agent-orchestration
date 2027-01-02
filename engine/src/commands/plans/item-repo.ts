import { realpathSync, statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";

import { hasDroppedGitStateEnv } from "../../core/git-exec.ts";
import { openPolicy } from "../../host/policy.ts";
import { toplevel } from "../ledger/log-repo.ts";
import { expandUser } from "../shared/paths.ts";
import { deferNow } from "../shared/result.ts";
import type { PlansEnv } from "./plan-file.ts";

/** Resolved `--repo` / `--repo-dir` checkout directory and its policy root (`dir` if it has a policy, else git root). */
export type ItemRepo = { readonly dir: string; readonly root: string };

/**
 * Rewrites `--repo-dir` (and `--repo-dir=VALUE`) to `--repo` so `SPEC.lastWins` applies argparse's
 * shared `dest="repo"` semantics when both flags appear. Checks every occurrence for an empty/blank
 * value (matching Python, which refuses any empty `--repo`/`--repo-dir` before last-wins). Skips
 * values of other valued flags and stops at `--`.
 */
export function rewriteRepoAlias(argv: readonly string[], valued: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i] ?? "";
    if (token === "--") {
      out.push(...argv.slice(i));
      break;
    }
    if (token === "--repo-dir" || token === "--repo") {
      out.push("--repo");
      const value = argv[i + 1];
      if (value !== undefined) {
        if (value.trim() === "") deferNow("empty checkout path");
        out.push(value);
        i++;
      }
      continue;
    }
    if (token.startsWith("--repo-dir=") || token.startsWith("--repo=")) {
      const value = token.slice(token.indexOf("=") + 1);
      if (value.trim() === "") deferNow("empty checkout path");
      out.push(`--repo=${value}`);
      continue;
    }
    if (valued.includes(token)) {
      out.push(token);
      const value = argv[i + 1];
      if (value !== undefined) {
        out.push(value);
        i++;
      }
      continue;
    }
    out.push(token);
  }
  return out;
}

/**
 * Validates and normalizes `item`'s `--repo` / `--repo-dir` value (matching `_checkout_directory`
 * and `_default_repo_dir`'s lexical `os.path.abspath`), returning the lexical checkout directory
 * and its policy root (`dir` when it has its own policy file, else the git root, matching
 * `_selected_repo_policy`). Missing, non-directory, or ambiguous checkout paths defer to Python
 * before any write.
 */
export function resolveItemRepo(
  raw: string | true | undefined,
  env: PlansEnv,
): ItemRepo | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string") return deferNow("flag value needs argparse");
  if (raw.trim() === "") return deferNow("empty checkout path");
  const expanded = expandUser(raw, env.env.HOME);
  if (expanded === undefined) return deferNow("expanduser needs argparse");
  if (expanded.includes("\0") || (expanded.startsWith("//") && !expanded.startsWith("///")))
    return deferNow("checkout path needs argparse");
  const dir = resolve(env.cwd, expanded);
  const probe = isAbsolute(expanded)
    ? expanded
    : `${env.cwd.endsWith("/") ? env.cwd : `${env.cwd}/`}${expanded}`;
  try {
    if (!statSync(probe).isDirectory()) return deferNow("checkout is not a directory");
  } catch {
    return deferNow("checkout missing or unreadable");
  }
  let policyDir = dir;
  if (expanded.split("/").includes("..")) {
    try {
      const realProbe = realpathSync.native(probe);
      if (realProbe !== realpathSync.native(dir)) policyDir = realProbe;
    } catch {
      return deferNow("checkout realpath failed");
    }
  }
  if (hasDroppedGitStateEnv(env.env, []))
    deferNow("Git state variables need Python before selecting repository policy");
  const top = toplevel({ cwd: policyDir, env: env.env }) ?? policyDir;
  const root = openPolicy(policyDir).found ? policyDir : top;
  return { dir, root };
}
