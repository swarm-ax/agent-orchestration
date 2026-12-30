import { closeSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";

import { assetsPath, loadAssets, preference, type AssetsLoad } from "../../core/assets.ts";
import { runBounded } from "../../host/discovery-process.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { defaultStatePrefixes, type StatePrefixes } from "../../plan-catalog/states.ts";
import { isArgv } from "../../supervision/adapter-command.ts";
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

export const text = (value: unknown): value is string =>
  typeof value === "string" &&
  value.trim() !== "" &&
  !pythonRegex(String.raw`[\0\r\n]`, "u").test(value);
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
const passed = [
  "PATH",
  "HOME",
  "LANG",
  "LC_ALL",
  "TMPDIR",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
  "XDG_RUNTIME_DIR",
];

function exportSessions(dir: string, command: string): string {
  const action = `fix ${sessionsCommandEnv} (a JSON argv array) and rerun`;
  let argv: string[];
  try {
    argv = JSON.parse(command) as string[];
    if (!isArgv(argv)) throw new Error();
  } catch {
    throw new Error(action);
  }
  const env: NodeJS.ProcessEnv = {};
  for (const key of passed) env[key] = process.env[key];
  const [file = "", ...args] = argv;
  const result = runBounded(file, [...args, "--repo-dir", dir, "--json"], {
    cwd: dir,
    env,
    timeoutMs: 5_000,
    maxBytes: 8 * 1024 * 1024,
  });
  if (result.errorCode === "ETIMEDOUT") throw new Error(`exporter timed out; ${action}`);
  if (result.status !== 0 || result.errorCode !== undefined)
    throw new Error(`exporter failed; ${action}`);
  if (result.stdout.includes("\ufffd")) throw new Error(`unreadable exporter output; ${action}`);
  return result.stdout;
}

export function readSessions(dir: string, file: string | undefined, command: string): Row {
  const json =
    file === undefined
      ? exportSessions(dir, command)
      : new TextDecoder("utf-8", { fatal: true }).decode(bytes(file));
  const snapshot = object(JSON.parse(json));
  if (snapshot.ok === undefined && snapshot.data === undefined) return snapshot;
  if (snapshot.schema !== 1 || snapshot.ok !== true) throw new Error("invalid sessions envelope");
  return object(snapshot.data);
}

/** The assets file in use, beside which the ledger and plans live, and its content. */
export function ownershipAssets(): { file: string; config: AssetsLoad } {
  const file = resolve(assetsPath(process.env, homedir()));
  const config = loadAssets(file, (path) =>
    lstatSync(path, { throwIfNoEntry: false }) === undefined ? undefined : bytes(path),
  );
  return { file, config };
}
function prClaim(value: unknown, repo: string): PR {
  const { forge, repo: named, id, head_sha } = object(value);
  if (
    !text(forge) ||
    !text(named) ||
    named.toLowerCase() !== repo.toLowerCase() ||
    !(text(id) || (typeof id === "number" && Number.isSafeInteger(id) && id > 0)) ||
    !text(head_sha) ||
    !pythonRegex(String.raw`^[0-9a-f]{40}(?:[0-9a-f]{24})?$`, "iu").test(head_sha)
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
  if (row.branch !== undefined) {
    if (!text(row.branch)) throw new Error("invalid ownership branch");
    const branch = row.branch.startsWith("refs/heads/") ? row.branch : "refs/heads/" + row.branch;
    if (!branchRef.test(branch)) throw new Error("invalid ownership branch");
    claims.push({ owner_ref, state, branch });
  }
  if (row.pr !== undefined) claims.push({ owner_ref, state, pr: prClaim(row.pr, repo) });
  if (state === "active" && claims.length === 0 && !gone)
    throw new Error("no verified ownership locator");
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
