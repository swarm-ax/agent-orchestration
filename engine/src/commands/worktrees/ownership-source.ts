import { closeSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, resolve } from "node:path";

import { assetsPath, loadAssets, preference, type AssetsLoad } from "../../core/assets.ts";
import { runGit } from "../../core/git-exec.ts";
import { spawnTextExec } from "../../core/git-text.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { defaultStatePrefixes, type StatePrefixes } from "../../plan-catalog/states.ts";
import { openSegment } from "../ledger/reader.ts";
import { validPrefixes } from "../plans/state-prefixes.ts";

export type Row = Record<string, unknown>;
type PR = { forge: string; repo: string; id: string | number; head_sha: string };
export type Claim = { owner_ref: string; state: "active" | "clear" } & (
  | { path: string }
  | { admin_dir: string }
  | { branch: string }
  | { pr: PR }
);
export function object(value: unknown): Row {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error("expected an ownership object");
  return value as Row;
}

const controlLine = pythonRegex(String.raw`[\0\r\n]`, "u");
export const text = (value: unknown): value is string =>
  typeof value === "string" && value.trim() !== "" && !controlLine.test(value);
export function bytes(path: string): Buffer {
  const segment = openSegment(path, () => {
    throw new Error("ownership file unreadable");
  });
  if (!segment) throw new Error("ownership file missing");
  try {
    return readFileSync(segment.fd);
  } finally {
    closeSync(segment.fd);
  }
}
export const sessionsCommandEnv = "AO_WORKTREES_SESSIONS_COMMAND";
export const t3SessionsSetup = `export ${sessionsCommandEnv}='["swarmready","worktree","sessions","--harness","t3","--lookup-timeout-ms","60000"]'`;
export const missingSessionsAction = `sessions exporter missing. For T3 Code, run ${t3SessionsSetup}. For another harness, configure its exporter using the format in orch worktrees ownership --help. With exact checkout ownership evidence, run orch worktrees --retire --path DIR`;
export const timeoutEnv = "AO_WORKTREES_SESSIONS_TIMEOUT_MS";

export function exportTimeoutMs(env: NodeJS.ProcessEnv): number {
  const value = Number(env[timeoutEnv] ?? "60000");
  if (!Number.isInteger(value) || value <= 0 || value > 2_147_483_647)
    throw new Error(`set ${timeoutEnv} to a positive number of milliseconds and rerun`);
  return value;
}

/** The assets file in use, beside which the ledger and plans live, and its content. */
export function ownershipAssets(): { file: string; config: AssetsLoad } {
  const file = resolve(assetsPath(process.env, homedir()));
  const config = loadAssets(file, (path) =>
    lstatSync(path, { throwIfNoEntry: false }) === undefined ? undefined : bytes(path),
  );
  return { file, config };
}
const commitSha = pythonRegex(String.raw`^[0-9a-f]{40}(?:[0-9a-f]{24})?$`, "iu");
function prClaim(value: unknown, repo: string): PR {
  const { forge, repo: named, id, head_sha } = object(value);
  if (
    !text(forge) ||
    !text(named) ||
    named.toLowerCase() !== repo.toLowerCase() ||
    !(text(id) || (typeof id === "number" && Number.isSafeInteger(id) && id > 0)) ||
    !text(head_sha) ||
    !commitSha.test(head_sha)
  )
    throw new Error("invalid ownership PR");
  return { forge, repo, id, head_sha };
}
function canonicalPath(
  path: unknown,
  gone: boolean,
  onMissing?: (path: string) => void,
): string | undefined {
  if (!text(path) || !isAbsolute(path)) throw new Error("invalid ownership path");
  try {
    const resolved = realpathSync(path);
    if (!text(resolved)) throw new Error("invalid canonical path");
    return resolved;
  } catch (error) {
    if ((gone || onMissing !== undefined) && (error as NodeJS.ErrnoException).code === "ENOENT") {
      onMissing?.(path);
      return undefined;
    }
    throw error;
  }
}

const branchRef = pythonRegex(
  String.raw`^refs/heads/(?![/.])(?!.*(?:/\.|\.\.|@\{|//|\.lock(?:/|$)))[^\x00-\x20\x7f~^:?*\[\\]+(?<![./])\Z`,
);
export function locators(
  row: Row,
  owner_ref: string,
  state: "active" | "clear",
  repo: string,
  missingPath?: (path: string) => void,
): Claim[] {
  const claims: Claim[] = [];
  let gone = false;
  for (const key of ["path", "admin_dir"] as const) {
    if (row[key] === undefined) continue;
    const path = canonicalPath(
      row[key],
      state === "clear",
      key === "path" ? missingPath : undefined,
    );
    if (key === "path" && path === undefined) gone = true;
    if (path !== undefined)
      claims.push(
        key === "path" ? { owner_ref, state, path } : { owner_ref, state, admin_dir: path },
      );
  }
  // A later checkout can reuse the same branch or PR.
  if (state === "clear") return claims;
  if (row.branch !== undefined) {
    if (!text(row.branch)) throw new Error("invalid ownership branch");
    const branch = row.branch.startsWith("refs/heads/") ? row.branch : "refs/heads/" + row.branch;
    if (!branchRef.test(branch)) throw new Error("invalid ownership branch");
    claims.push({ owner_ref, state, branch });
  }
  if (row.pr !== undefined) claims.push({ owner_ref, state, pr: prClaim(row.pr, repo) });
  if (claims.length === 0 && !gone) throw new Error("no verified ownership locator");
  return claims;
}

export function planPrefixes(config: AssetsLoad): StatePrefixes {
  if (!config.ok) throw new Error("unreadable assets");
  const configured = preference(config.assets, "board.state_prefixes");
  if (configured === undefined) return defaultStatePrefixes;
  const prefixes = validPrefixes(configured);
  if (prefixes === undefined) throw new Error("invalid plan state prefixes");
  return prefixes;
}

/** A path git printed, without its delimiter only: a directory name may end in a space. */
export function printedPath(stdout: Uint8Array): string {
  const end =
    stdout.length > 0 && stdout[stdout.length - 1] === 0x0a ? stdout.length - 1 : stdout.length;
  return new TextDecoder("utf-8", { ignoreBOM: true }).decode(stdout.subarray(0, end));
}

const remoteOrigin = pythonRegex(
  String.raw`^(?:(?:https?|ssh|git)://(?:[^/@]+@)?([^/]+)/|[^@/]+@([^:/]+):)([^\s?#]+)\Z`,
);
const gitSuffix = pythonRegex(String.raw`(?:\.git)?/?\Z`);
export function repository(dir: string): string {
  const options = { cwd: dir, env: process.env, keepEnv: [], timeoutMs: 5000 };
  const git = (...args: string[]) => runGit(spawnTextExec, args, options);
  const result = git("rev-parse", "--path-format=absolute", "--git-common-dir");
  if (result.code !== 0) throw new Error("repository unavailable");
  const common = realpathSync(printedPath(result.stdoutBytes) || ".");
  const origin = git("config", "--get", "remote.origin.url");
  if (origin.code === 1 || origin.stdout.startsWith("file://")) return dirname(common);
  if (origin.code !== 0) throw new Error("origin unavailable");
  const remote = origin.stdout.trimEnd();
  const match = remoteOrigin.exec(remote);
  if (match === null && remote.includes(":")) throw new Error("unsupported origin");
  if (match === null) return dirname(common);
  const [, host, scpHost, path] = match;
  return `${host ?? scpHost}/${path?.replace(gitSuffix, "")}`.toLowerCase();
}

const networkUrl = pythonRegex(String.raw`^(?:https?|ssh|git)://[^/]+/.+\Z`);
const unsafeCharacter = pythonRegex(String.raw`[\s\x00-\x1f\x7f-\x9f\ufffd\\@?#]`);

/** Only forward a single, unrevised network URL that is safe to include in argv. */
export function trustedOrigin(root: string, env: NodeJS.ProcessEnv): string | undefined {
  const options = { cwd: root, env, timeoutMs: 5_000 };
  const raw = runGit(spawnTextExec, ["config", "--get-all", "remote.origin.url"], options);
  if (raw.code !== 0 || !raw.stdout.endsWith("\n")) return undefined;
  const url = raw.stdout.slice(0, -1);
  if (unsafeCharacter.test(url) || !networkUrl.test(url) || !URL.canParse(url)) return undefined;
  const effective = runGit(spawnTextExec, ["remote", "get-url", "--all", "origin"], options);
  return effective.code === 0 && effective.stdout === raw.stdout ? url : undefined;
}
