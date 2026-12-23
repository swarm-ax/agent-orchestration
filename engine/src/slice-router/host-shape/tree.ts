import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync, readdirSync, readlinkSync } from "node:fs";
import { join } from "node:path";

import { pythonRegex } from "../../parity/regex.ts";

export type Tree = Record<string, string>;

/** Type, mode and bytes of everything below `dir`; nothing is left out. */
export function tree(dir: string): Tree {
  const found: Tree = {};
  const visit = (path: string, name: string): void => {
    const info = lstatSync(path);
    const mode = (info.mode & 0o7777).toString(8);
    if (info.isDirectory()) {
      found[name] = `dir ${mode}`;
      for (const child of readdirSync(path).sort()) visit(join(path, child), join(name, child));
    } else if (info.isSymbolicLink()) found[name] = `link ${readlinkSync(path)}`;
    else found[name] = `file ${mode} ${readFileSync(path, "latin1")}`;
  };
  visit(dir, ".");
  return found;
}

// Random ids and the clock are the only differences allowed between the two engines.
const NOISE: [RegExp, string][] = [
  [
    pythonRegex(String.raw`\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:\d\d)?`, "g"),
    "<time>",
  ],
  [
    pythonRegex(String.raw`[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}`, "g"),
    "<uuid>",
  ],
  [pythonRegex(String.raw`"idempotency_key": ?"[0-9a-f]{32}"`, "g"), '"idempotency_key":"<key>"'],
  // The lease token `operator-turn acquire` mints, and the digest it stores.
  [pythonRegex(String.raw`token: [A-Za-z0-9_-]{32}`, "g"), "token: <token>"],
  [pythonRegex(String.raw`"token_sha256": "[0-9a-f]{64}"`, "g"), '"token_sha256": "<sha>"'],
];
export const scrub = (text: string): string =>
  NOISE.reduce((done, [from, to]) => done.replaceAll(from, to), text);

/**
 * One written file, ready to compare across engines. A lock database's header bytes 92-99 name the
 * SQLite library that last wrote it (Python and Node link their own); every other byte must match.
 */
export function comparableFile(name: string, text: string): string {
  if (!name.endsWith(".lock.sqlite")) return scrub(text);
  const start = text.indexOf("SQLite format 3");
  if (start === -1) return text;
  return `${text.slice(0, start + 92)}<library>${text.slice(start + 100)}`;
}

/**
 * Makes `dir` a checkout with a base commit (also `origin/main`) and one change on `main`, with
 * fixed authors and dates. Fetching is disabled: the remote only names the plan's repository.
 */
export function commit(dir: string, path: string): { base: string; head: string } {
  const who = { NAME: "fixture", EMAIL: "fixture@example.invalid", DATE: "2026-12-01T00:00:00Z" };
  const env: Record<string, string> = { PATH: path, GIT_CONFIG_GLOBAL: "/dev/null" };
  env.GIT_CONFIG_NOSYSTEM = "1";
  for (const [key, value] of Object.entries(who))
    for (const role of ["AUTHOR", "COMMITTER"]) env[`GIT_${role}_${key}`] = value;
  const git = (...args: string[]): string =>
    execFileSync("git", args, { cwd: dir, env, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main", "--template=");
  git("add", ".agents");
  git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  git("update-ref", "refs/remotes/origin/main", base);
  git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  git("add", "-A");
  git("commit", "-qm", "change");
  git("remote", "add", "origin", "https://github.com/maintainers/orchard.git");
  git("config", "protocol.allow", "never");
  return { base, head: git("rev-parse", "HEAD") };
}
