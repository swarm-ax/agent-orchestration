// Apart from review-pack/hermetic-git.ts so the native binary can carry it: it sends git no input.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runGit, spawnTextExec, type Exec, type GitResult } from "./entry.ts";
export type { Exec };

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

export type IsolatedMergeTreeResult =
  | { readonly ok: true; readonly code: number; readonly stdout: string }
  | { readonly ok: false };

/**
 * Runs `git merge-tree --write-tree <first> <second>` inside an isolated bare repository with
 * `info/attributes` forced to `* merge=text\n` and `objects/info/alternates` pointing at
 * `objectsDir`, matching `_verify_merge_tree` in `orch_merge_review.py`.
 */
export function isolatedMergeTree(
  objectsDir: string,
  objectFormat: "sha1" | "sha256",
  first: string,
  second: string,
  callerEnv: Readonly<Record<string, string | undefined>> = process.env,
  exec: Exec = spawnTextExec,
): IsolatedMergeTreeResult {
  const env: Record<string, string | undefined> = { ...CHECKOUT_ENV, GIT_TERMINAL_PROMPT: "0" };
  for (const [key, value] of Object.entries(callerEnv))
    if (!key.startsWith("GIT_")) env[key] = value;
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_CONFIG_GLOBAL = "/dev/null";
  env.GIT_ATTR_NOSYSTEM = "1";
  const keepEnv = Object.keys(env);
  let dir: string | undefined;
  try {
    dir = mkdtempSync(join(tmpdir(), "orch-merge-tree-"));
    const init = runGit(
      exec,
      ["init", "--bare", "--quiet", "--template=", `--object-format=${objectFormat}`],
      { cwd: dir, env, keepEnv },
    );
    if (init.code !== 0) return { ok: false };
    mkdirSync(join(dir, "info"), { recursive: true });
    writeFileSync(join(dir, "info", "attributes"), "* merge=text\n", "utf8");
    writeFileSync(join(dir, "objects", "info", "alternates"), `${objectsDir}\n`, "utf8");
    const res = runGit(exec, [...CHECKOUT_PREFIX, "merge-tree", "--write-tree", first, second], {
      cwd: dir,
      env,
      keepEnv,
    });
    return { ok: true, code: res.code, stdout: res.stdout };
  } catch {
    return { ok: false };
  } finally {
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
}
