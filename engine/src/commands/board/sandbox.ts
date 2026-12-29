import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  opendirSync,
  statSync,
  readdirSync,
  type Dir,
} from "node:fs";
import { dirname, join, resolve } from "node:path";

import type { Saves } from "../../backlog/ledger-segments.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { readBounded } from "../../supervision/plans.ts";
import { checkoutRoot } from "../selection/io.ts";
import { deferNow, type SelectionEnv } from "../selection/types.ts";

/** Resolved once by the caller; nothing here reads the process environment except git. */
export { forgeCachePath } from "../shared/sandbox.ts";

export type BoardEnv = SelectionEnv & {
  /** `$HOME`, the base of Python's `~`-relative output paths. */
  home: string;
  /** The caller's environment for git (default: this process's). */
  env?: NodeJS.ProcessEnv;
};

/** A board run: the ledger read's cache writes wait in `saves` until the board has answered. */
export type BoardRun = BoardEnv & { saves: Saves };

const SHOWN_MAX = 120;
const unprintable = pythonRegex(String.raw`[^\x20-\x7e]`);
const ledgerCompanion = pythonRegex(
  String.raw`^ledger\.jsonl\.(?:archive-|rollup|(?:order|usage\.jsonl)\Z)`,
);

/** Only a clean ENOENT proves absence; a dangling link, ENOTDIR or a permission error is not. */
export function absent(path: string): boolean {
  try {
    lstatSync(path);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}

const plain = (path: string): string => {
  if (path.startsWith("//")) deferNow("path form needs Python");
  return path;
};

/**
 * The oracle reads assets.yaml, the repo policy, the plans directory, the ledger and the worktree
 * summary before it validates anything. Only a host where none of them exists has one fixed
 * outcome, so anything else (present, dangling, unreadable) defers. The plans folder the caller
 * will list itself (`plans`) may exist: `plansEntries` decides what is inside it.
 * Reconciliation can read ledger segments even when the active ledger is absent.
 */
export function requireQuietHost(env: BoardEnv, plans?: string, reconcile = false): void {
  const assets = resolve(env.cwd, plain(env.assetsPath));
  const dir = dirname(assets);
  const folder = join(dir, "plans");
  for (const path of [assets, ...(folder === plans ? [] : [folder]), join(dir, "ledger.jsonl")])
    if (!absent(path)) deferNow("assets, plans or ledger present or unreadable");
  let names: string[] = [];
  try {
    names = readdirSync(dir);
    if (names.some((name) => name.startsWith(".worktrees-"))) deferNow("worktree summary present");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") deferNow("assets directory unreadable");
  }
  if (reconcile && names.some((name) => ledgerCompanion.test(name)))
    deferNow("board reconciliation of ledger segments without assets needs Python");
  const root = checkoutRoot(env.cwd, env.env);
  for (const file of [".agents/orchestration.md", "AGENTS.md"])
    if (!absent(join(root, file))) deferNow("repo policy present or unreadable");
}

/** `_plans_dir`: `--plans-dir`, else `plans/` next to assets.yaml, as an absolute path. */
export function plansDir(env: BoardEnv, flag: string | undefined): string {
  const assets = resolve(env.cwd, plain(env.assetsPath));
  return resolve(env.cwd, flag === undefined ? join(dirname(assets), "plans") : plain(flag));
}

/** `_board_paths`: a plan is `<slug>.md` (not `.log.md`); a lone `.threads.json` is a legacy snapshot. */
export const planFile = (name: string): boolean =>
  name.endsWith(".md") && !name.endsWith(".log.md");
export const legacySnapshot = (name: string): boolean => name.endsWith(".threads.json");

/**
 * The names in an existing plans folder, as `os.listdir` sees them; undefined when it is cleanly
 * absent. A link that leads nowhere, a file, a folder that cannot be read: the open decides.
 */
export function plansEntries(path: string): string[] | undefined {
  let dir: Dir;
  try {
    dir = opendirSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" && absent(path)) return undefined;
    return deferNow("plans folder is not a readable directory");
  }
  try {
    const names: string[] = [];
    for (let entry = dir.readSync(); entry !== null; entry = dir.readSync()) names.push(entry.name);
    return names;
  } catch {
    return deferNow("plans folder cannot be listed");
  } finally {
    dir.closeSync();
  }
}

function trimSlashes(text: string): string {
  let end = text.length;
  while (end > 0 && text[end - 1] === "/") end--;
  return text.slice(0, end);
}

/** `_shown(_safe_path(path), 120)`: `~`-relative under HOME, else the last segment. */
export function safePath(env: BoardEnv, path: string): string {
  if (!env.home.startsWith("/") || env.home.startsWith("//")) deferNow("home directory unknown");
  const home = trimSlashes(env.home);
  const shown =
    path === home || path.startsWith(home + "/")
      ? "~" + path.slice(home.length)
      : (trimSlashes(path).split("/").pop() ?? "") || "?";
  if (unprintable.test(shown) || shown.length > SHOWN_MAX) deferNow("path text needs Python");
  return shown;
}

/** A file's identity and change times; empty when it cannot be had: its reader then decides. */
export function stampOf(path: string): string {
  try {
    const at = statSync(path, { bigint: true });
    return `${at.dev}:${at.ino}:${at.size}:${at.mtimeNs}:${at.ctimeNs}`;
  } catch {
    return "";
  }
}

/** Every plan file with its identity and change times, to tell whether one changed. */
export function planStamps(pdir: string): string {
  return (plansEntries(pdir) ?? [])
    .filter(planFile)
    .sort()
    .map((name) => `${name}/${stampOf(join(pdir, name))}`)
    .join("/");
}

/**
 * `datetime.fromtimestamp(st_mtime)` in seconds: `st_mtime` is the nearest double, and its
 * fraction rounds half to even at the microsecond.
 */
function pythonMtime(ns: bigint): number {
  // `st_mtime` adds the nanoseconds to the second below the instant, before the epoch too.
  const nanos = ((ns % 1_000_000_000n) + 1_000_000_000n) % 1_000_000_000n;
  const stamp = Number((ns - nanos) / 1_000_000_000n) + 1e-9 * Number(nanos);
  const whole = Math.trunc(stamp);
  const scaled = (stamp - whole) * 1e6;
  let micros = Math.round(scaled);
  if (micros - scaled === 0.5 && micros % 2 !== 0) micros -= 1;
  return whole + micros / 1e6;
}

/** Content and modification time (seconds) from one descriptor, never a link or FIFO. */
export function planSnapshot(path: string, maxBytes: number): { bytes: Buffer; mtime: number } {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd, { bigint: true });
    const bytes = info.isFile() ? readBounded(fd, maxBytes) : undefined;
    if (bytes === undefined) return deferNow("plan is not a small regular file");
    return { bytes, mtime: pythonMtime(info.mtimeNs) };
  } finally {
    closeSync(fd);
  }
}
