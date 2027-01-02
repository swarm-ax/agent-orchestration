import {
  accessSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readlinkSync,
  readSync,
  statSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

import {
  opaqueArgument,
  opaqueText,
  printable,
  pyPrintable,
  utf8,
  utf8Io,
} from "../../host/text.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { readStableRetry, replaceChecked, type readStable } from "../../plan-catalog/files.ts";
import { checkLockPath, holdPlanLock, PLAN_LOCK } from "../../plan-catalog/lock.ts";
import { expandUser, pyJoin } from "../shared/paths.ts";
import { Deferral, deferNow, handled, type CommandResult } from "../shared/result.ts";
import { isAbsent, planTarget, realPathOf, requireNoAssetsOrLedger } from "../shared/sandbox.ts";
import { planOf, scanPlanBody, type PlansBase } from "./plan-text.ts";

/** The caller's `env` supplies `PATH` and the `AO_PLAN_LOCK_FD` of a parent that holds the plan's lock. */
export type PlansEnv = PlansBase & { env: Readonly<Record<string, string | undefined>> };

const MAX_PLAN_BYTES = 4 * 1024 * 1024;
// A bare or relative path of plain segments: no `~`, `.`, `..` or empty segment, so `realpath`
// and `expanduser` cannot read the name any other way than the port does. A hidden segment
// (`.config`, `..d`) is a plain name to both.
const SEGMENT = String.raw`(?:[A-Za-z0-9_]|\.[A-Za-z0-9_-]|\.\.[A-Za-z0-9_.-])[A-Za-z0-9_.-]*`;
const SPELLING = pythonRegex(String.raw`^/?(?:${SEGMENT}/)*${SEGMENT}\Z`);
const PRINTED = pythonRegex(String.raw`^[\x20-\x7e]+\Z`);
const NON_ASCII = pythonRegex(String.raw`[^\x00-\x7f]`, "g");
export { rstrip } from "../../host/text.ts";

export type Plan = {
  path: string;
  base: ReturnType<typeof readStable>;
  /** `readlines()` of the plan: every line keeps its own terminator. */
  lines: string[];
  /** The lines without terminators and with fenced blocks blanked (`_read_plan["plain"]`). */
  plain: string[];
  span: readonly [number, number] | undefined;
};

/** The oracle reads assets.yaml and the ledger around a plan write: only a sandbox without them is decided here. */
export function requireSandbox(env: PlansEnv, policy: boolean): void {
  requireNoAssetsOrLedger(resolve(env.cwd, env.assetsPath));
  const files = [
    join(env.repoRoot, ".agents", "orchestration.md"),
    join(env.repoRoot, "AGENTS.md"),
  ];
  if (policy && !files.every(isAbsent)) deferNow("repository policy present");
}

/** `planTarget` of a named plan, whose real path the oracle prints and takes the slug from. */
function planAt(full: string, opaqueEnv?: PlansEnv["env"]): string | undefined {
  const path = planTarget(full);
  if (path === undefined) return undefined;
  if (opaqueEnv === undefined ? !PRINTED.test(path) : !pyPrintable(path))
    deferNow("plan path needs Python");
  if (opaqueEnv !== undefined) printable(path, opaqueEnv);
  if (basename(path) === ".md") deferNow("a plan file named .md has no slug");
  return path;
}

/** A name of plain segments, which `realpath` and `expanduser` read only one way. */
export const plainName = (name: string): boolean => SPELLING.test(name);

/**
 * `_item_path`: a bare name that names nothing in the working directory is `plans/<name>.md`
 * beside assets.yaml. Only callers that use the path literally can opt into opaque characters.
 */
function namedPlanPath(
  env: PlansEnv,
  name: string,
  opaque: boolean,
  plansDir?: string,
): string | undefined {
  if (opaque) opaqueArgument(name, env.env);
  const spelling = opaque ? name.replace(NON_ASCII, "x") : name;
  if (!SPELLING.test(spelling)) return undefined;
  const here = resolve(env.cwd, name);
  if (name.includes("/") || !isAbsent(here)) return here;
  const file = name.endsWith(".md") ? name : `${name}.md`;
  return resolve(plansDirectory(env, plansDir), file);
}

export function locateNamed(
  env: PlansEnv,
  name: string,
  opaque = false,
  plansDir?: string,
): string | undefined {
  const target = namedPlanPath(env, name, opaque, plansDir);
  return target === undefined ? undefined : planAt(target, opaque ? env.env : undefined);
}

export function missingNamed(env: PlansEnv, name: string, plansDir?: string): string {
  const target = namedPlanPath(env, name, true, plansDir) ?? deferNow("plan path needs Python");
  return printable(realPathOf(target), env.env);
}

export function plansDirectory(env: PlansEnv, plansDir?: string): string {
  return plansDir === undefined
    ? resolve(dirname(resolve(env.cwd, env.assetsPath)), "plans")
    : resolve(env.cwd, plansDir);
}

const ABSENT_CODES = new Set(["ENOENT", "ELOOP", "ENOTDIR", "EACCES", "EPERM", "ENAMETOOLONG"]);

function isAbsentCode(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code !== undefined && ABSENT_CODES.has(code);
}

/** Matches Python `os.path.exists` during candidate probing; unexpected errors still throw. */
function pathExists(path: string): boolean {
  try {
    statSync(path);
    return true;
  } catch (error) {
    if (isAbsentCode(error)) return false;
    throw error;
  }
}

const isOsError = (error: unknown): boolean =>
  typeof (error as NodeJS.ErrnoException | undefined)?.code === "string";

function readSymlinkTarget(path: string): string {
  const raw = readlinkSync(path, { encoding: "buffer" });
  try {
    return utf8.decode(raw);
  } catch {
    return deferNow("plan path needs Python");
  }
}

/** Matches Python `os.path.realpath(..., strict=False)` without the kernel symlink limit. */
function realpathLoose(filename: string, cwd: string): string {
  const rest: (string | undefined)[] = filename.split("/").reverse();
  let partCount = rest.length;
  let path = filename.startsWith("/") ? "/" : cwd;
  const seen = new Map<string, string | undefined>();
  while (partCount > 0) {
    const name = rest.pop();
    if (name === undefined) {
      const link = rest.pop();
      if (link !== undefined) seen.set(link, path);
      continue;
    }
    partCount -= 1;
    if (name === "" || name === ".") continue;
    if (name === "..") {
      const slash = path.lastIndexOf("/");
      path = slash > 0 ? path.slice(0, slash) : "/";
      continue;
    }
    const newpath = path === "/" ? `/${name}` : `${path}/${name}`;
    let target: string | undefined;
    try {
      const info = lstatSync(newpath);
      if (!info.isSymbolicLink()) {
        path = newpath;
        continue;
      }
      if (seen.has(newpath)) {
        path = seen.get(newpath) ?? newpath;
        continue;
      }
      target = readSymlinkTarget(newpath);
    } catch (error) {
      if (!isOsError(error)) throw error;
    }
    if (target !== undefined) {
      if (target.startsWith("/")) path = "/";
      seen.set(newpath, undefined);
      rest.push(newpath, undefined);
      const parts = target.split("/").reverse();
      for (const part of parts) rest.push(part);
      partCount += parts.length;
      continue;
    }
    path = newpath;
  }
  return path;
}

/** Shared Python `_item_path` helper used by both `locateItem` and `namesPlan`. */
function resolvedItemPath(env: PlansEnv, name: string, assetsPath = env.assetsPath): string {
  const expanded = expandUser(name, env.env.HOME);
  if (expanded === undefined) return deferNow("item path requires a user home lookup");
  let target = expanded;
  if (target !== "" && !target.includes("/") && !pathExists(pyJoin(env.cwd, target))) {
    const file = target.endsWith(".md") ? target : `${target}.md`;
    target = join(dirname(resolve(env.cwd, assetsPath)), "plans", file);
  }
  const path = realpathLoose(target, env.cwd);
  if (path.includes("\ufffd")) deferNow("plan path needs Python");
  return path;
}

/** Item modes accept literal paths, including relative segments resolved by the filesystem. */
export function locateItem(env: PlansEnv, name: string): string | undefined {
  const path = planTarget(resolvedItemPath(env, name));
  if (path !== undefined) printable(path, env.env);
  return path;
}

export const unreadableItem = (): CommandResult =>
  handled(1, ["action: use a readable plan file and grant write access for item updates"]);

/**
 * `_item_path(slug) == realpath(plan)`: a name that exists beside the caller is that file, any
 * other name is `<assets dir>/plans/<name>.md`, links followed either way.
 */
export function namesPlan(env: PlansEnv, assets: string, slug: string, plan: string): boolean {
  return resolvedItemPath(env, slug, assets) === plan;
}

/** Bounded, non-blocking read of a plain file: a FIFO, `/dev/zero` or a huge file defers at once. */
function readBounded(path: string): Buffer {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > MAX_PLAN_BYTES)
      deferNow("plan is not a plain file of sane size");
    const buffer = Buffer.alloc(info.size + 1);
    if (readSync(fd, buffer, 0, buffer.length, null) !== info.size) deferNow("plan changed");
    return buffer.subarray(0, info.size);
  } finally {
    closeSync(fd);
  }
}

/** Bounded retry around `readStable` for pre-write plan reads; defers cleanly if mutations persist. */
function readPlanStable(path: string): ReturnType<typeof readStable> {
  try {
    return readStableRetry(path, readBounded);
  } catch (error) {
    if (error instanceof Error && error.message === "Markdown changed while being read")
      deferNow("plan changed");
    throw error;
  }
}

/** A plan as the oracle reads it: strict UTF-8 inside the host layer's opaque set. */
export function viewPlan(path: string, locale?: PlansEnv["env"]): Plan {
  const base = readPlanStable(path);
  const text = opaqueText(base.bytes, "plan");
  if (locale !== undefined) printable(text, locale);
  return { path, base, ...planOf(text) };
}

export function scanPlan(path: string): Plan {
  const base = readPlanStable(path);
  return { path, base, ...scanPlanBody(utf8.decode(base.bytes)) };
}

export { requireDecisionText, scanPlanText } from "./plan-text.ts";

/** The oracle's `_atomic_text(expected=...)`: staged beside the plan, same mode, replaced only if unchanged. */
function writePlan(plan: Plan, lines: readonly string[], beforeWrite?: () => void): void {
  replaceChecked(
    plan.path,
    plan.base,
    Buffer.from(lines.join(""), "utf8"),
    readBounded,
    beforeWrite,
  );
}

/** Decides `work` on an unlocked read of the plan and writes nothing; `itemHost` checked the encoding. */
export function readPlan(
  env: PlansEnv,
  path: string,
  work: (plan: Plan) => CommandResult,
): CommandResult {
  const result = work(viewPlan(path));
  if (result.status === "handled") printable(result.stdout, env.env);
  return result;
}

/** What a plan edit decided: the command's result and, when the plan changes, its new lines. */
export type Edit = {
  result: CommandResult;
  lines?: readonly string[] | undefined;
  beforeWrite?: (() => void) | undefined;
  commit?: ((write: () => CommandResult) => CommandResult) | undefined;
};

/**
 * Preflights `work` on an unlocked read before opening the plan lock.
 * Then, under the plan's Items lock (the SQLite file Python takes too), decides it again
 * on the locked read and replaces the plan only when `work` returned new lines.
 */
export function editPlan(
  env: PlansEnv,
  path: string,
  work: (plan: Plan) => Edit,
  checkParentSync = false,
): CommandResult {
  utf8Io(env.env);
  // Check the output's encoding during preflight and again after taking the lock.
  const decided = (plan: Plan): Edit => {
    const edit = work(plan);
    if (edit.result.status === "handled") printable(edit.result.stdout, env.env);
    return edit;
  };
  const preview = decided(viewPlan(path, env.env));
  if (checkParentSync && preview.lines !== undefined && process.platform !== "win32") {
    // Replacing the plan syncs its parent directory after rename, which requires read access.
    try {
      accessSync(dirname(path), constants.R_OK);
    } catch {
      return deferNow("plan directory cannot be opened for sync");
    }
  }
  // A closed directory takes no new plan and no lock that SQLite still has to write. Said before the
  // lock, it leaves a keyed call to Python before its store changes. An edit with its own commit
  // answers for the plan.
  const lock = lstatSync(path + PLAN_LOCK, { throwIfNoEntry: false });
  if ((preview.lines !== undefined && preview.commit === undefined) || (lock?.size ?? 0) === 0) {
    try {
      accessSync(dirname(path), constants.W_OK | constants.X_OK);
    } catch {
      return deferNow("plan directory cannot be written");
    }
  }
  let release: () => void;
  try {
    checkLockPath(path);
    release = holdPlanLock(path, env.env);
  } catch {
    return deferNow("plan lock is busy, a link, a special file or not private");
  }
  try {
    const plan = viewPlan(path, env.env);
    const edit = decided(plan);
    const write = () => saveEdit(plan, edit);
    return edit.commit === undefined ? write() : edit.commit(write);
  } finally {
    release();
  }
}

export { checkLockPath, holdPlanLock };

export function requireSyncDir(path: string): void {
  if (process.platform === "win32") return;
  try {
    accessSync(dirname(path), constants.R_OK | constants.W_OK);
  } catch {
    deferNow("plan directory cannot be opened for sync");
  }
}

export function saveEdit(plan: Plan, edit: Edit): CommandResult {
  if (edit.lines !== undefined) {
    const bytes = Buffer.from(edit.lines.join(""), "utf8");
    try {
      writePlan(plan, edit.lines, edit.beforeWrite);
    } catch (error) {
      // A failure once the new plan is in place must not defer: Python would redo an edit that landed.
      if (
        error instanceof Deferral ||
        bytes.equals(plan.base.bytes) ||
        !isWritten(plan.path, bytes)
      )
        throw error;
      return handled(1, [
        `error: ${basename(plan.path)} was updated but the update could not be confirmed`,
        "action: read the plan and rerun the command only if the change is missing",
      ]);
    }
  }
  return edit.result;
}

function isWritten(path: string, bytes: Buffer): boolean {
  try {
    return readBounded(path).equals(bytes);
  } catch {
    return false;
  }
}
