import {
  accessSync,
  closeSync,
  constants,
  fstatSync,
  openSync,
  readSync,
  realpathSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

import { stateSpan, unfenced } from "../../commands-plans/plan-table.ts";
import type { PlansEnv as PlansBase } from "../../commands-plans/types.ts";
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
import { holdPlanLock } from "../../plan-catalog/lock.ts";
import { deferOnUnsafeLock } from "../shared/lock-db.ts";
import { expandUser, pyJoin } from "../shared/paths.ts";
import { deferNow, handled, type CommandResult } from "../shared/result.ts";
import { isAbsent, planTarget, requireNoAssetsOrLedger } from "../shared/sandbox.ts";

/** The caller's `env` supplies `PATH` and the `AO_PLAN_LOCK_FD` of a parent that holds the plan's lock. */
export type PlansEnv = PlansBase & { env: Readonly<Record<string, string | undefined>> };

export const MAX_PLAN_BYTES = 4 * 1024 * 1024;
// A bare or relative path of plain segments: no `~`, `.`, `..` or empty segment, so `realpath`
// and `expanduser` cannot read the name any other way than the port does. A hidden segment
// (`.config`, `..d`) is a plain name to both.
const SEGMENT = String.raw`(?:[A-Za-z0-9_]|\.[A-Za-z0-9_-]|\.\.[A-Za-z0-9_.-])[A-Za-z0-9_.-]*`;
const SPELLING = pythonRegex(String.raw`^/?(?:${SEGMENT}/)*${SEGMENT}\Z`);
const PRINTED = pythonRegex(String.raw`^[\x20-\x7e]+\Z`);
const NON_ASCII = pythonRegex(String.raw`[^\x00-\x7f]`, "g");
const SPACE_END = pythonRegex(String.raw`[\t-\r\x1c-\x20]+\Z`);

/** Python `str.rstrip()` for text inside the opaque set, which holds no other space. */
export function rstrip(text: string): string {
  const tail = SPACE_END.exec(text);
  return tail === null ? text : text.slice(0, tail.index);
}

/** `readlines()` of text read with `newline=""`: a line ends at `\n`, `\r` or `\r\n` and keeps it. */
function splitLines(text: string): string[] {
  const lines: string[] = [];
  let from = 0;
  for (let at = 0; at < text.length; at++) {
    if (text[at] !== "\n" && text[at] !== "\r") continue;
    if (text[at] === "\r" && text[at + 1] === "\n") at++;
    lines.push(text.slice(from, at + 1));
    from = at + 1;
  }
  return from < text.length ? [...lines, text.slice(from)] : lines;
}

/** `line.rstrip("\r\n")`. */
function withoutEnd(line: string): string {
  let end = line.length;
  while (end > 0 && (line[end - 1] === "\n" || line[end - 1] === "\r")) end--;
  return line.slice(0, end);
}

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
export function locateNamed(env: PlansEnv, name: string, opaque = false): string | undefined {
  if (opaque) opaqueArgument(name, env.env);
  const spelling = opaque ? name.replace(NON_ASCII, "x") : name;
  if (!SPELLING.test(spelling)) return undefined;
  const here = resolve(env.cwd, name);
  const opaqueEnv = opaque ? env.env : undefined;
  if (name.includes("/") || !isAbsent(here)) return planAt(here, opaqueEnv);
  const file = name.endsWith(".md") ? name : `${name}.md`;
  return planAt(resolve(dirname(resolve(env.cwd, env.assetsPath)), "plans", file), opaqueEnv);
}

/** realpath resolves missing segments lexically and follows each existing prefix. */
function resolveMissing(path: string): string {
  let prefix = "/";
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      prefix = dirname(prefix);
      continue;
    }
    const next = join(prefix, part);
    prefix = isAbsent(next) ? next : realpathSync.native(next);
  }
  return prefix;
}

/** Item modes accept literal paths, including relative segments resolved by the filesystem. */
export function locateItem(env: PlansEnv, name: string): string | undefined {
  const expanded = expandUser(name, env.env.HOME);
  if (expanded === undefined) return deferNow("item path requires a user home lookup");
  const here = pyJoin(env.cwd, expanded);
  const file = expanded.endsWith(".md") ? expanded : `${expanded}.md`;
  const target =
    expanded.includes("/") || !isAbsent(here)
      ? here
      : join(dirname(resolve(env.cwd, env.assetsPath)), "plans", file);
  const path =
    planTarget(target) ??
    (target.split("/").includes("..") ? planTarget(resolveMissing(target)) : undefined);
  if (path !== undefined) printable(path, env.env);
  return path;
}

export const unreadableItem = (): CommandResult =>
  handled(1, [
    "error: item plan is not readable",
    "action: use a readable plan file and grant write access for item updates",
  ]);

/**
 * `_item_path(slug) == realpath(plan)`: a name that exists beside the caller is that file, any
 * other name is `<assets dir>/plans/<name>.md`, links followed either way.
 */
export function namesPlan(env: PlansEnv, assets: string, slug: string, plan: string): boolean {
  let here = resolve(env.cwd, slug);
  if (isAbsent(here)) {
    here = resolve(dirname(resolve(env.cwd, assets)), "plans", `${slug}.md`);
    if (isAbsent(here)) return false;
  }
  try {
    return realpathSync.native(here) === plan;
  } catch {
    return deferNow("plan name is a dangling link or unreadable");
  }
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

function planOf(text: string): Pick<Plan, "lines" | "plain" | "span"> {
  const lines = splitLines(text);
  const plain = unfenced(lines.map(withoutEnd));
  return { lines, plain, span: stateSpan(plain) };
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

// Characters outside the admitted text that change no row search: emoji, math and other symbols
// are neither word, space nor digit to either reader; other numbers, BMP decimal digits, BMP
// caseless letters assigned up to Unicode 13 (matching UNREAD's cutoff) and astral letters are
// word characters only.
const SYMBOL = pythonRegex(String.raw`[\p{So}\ufe0f]|(?=\p{Sm})[\u0080-\uFFFF]`, "gu");
const BMP_LO_AFTER_13 = String.raw`[\u0295\u0870-\u088f\u08b5\u08c8\u0c5c\u0c5d\u0cdc\u0cdd\u170d\u171f\u1b4c\u9ffd-\u9fff]`;
const WORD = pythonRegex(
  String.raw`\p{No}|(?=[\p{Lo}\p{Nd}])(?!${BMP_LO_AFTER_13})[\u0080-\uFFFF]|(?=\p{L})[\u{10000}-\u{10FFFF}]`,
  "gu",
);

/**
 * A plan only searched for rows, never printed or written. It is parsed as written, so no line
 * changes shape and no cell changes value; those characters are only set aside to admit the rest.
 */
export function scanPlan(path: string): Plan {
  const base = readPlanStable(path);
  const text = utf8.decode(base.bytes);
  opaqueText(Buffer.from(text.replace(SYMBOL, "~").replace(WORD, "_"), "utf8"), "plan");
  return { path, base, ...planOf(text) };
}

/** Owner decisions depend on word boundaries in states and refs. Node can classify
 * letters and numbers as words before the Python host knows those code points. */
export function requireDecisionText(text: string): void {
  opaqueText(Buffer.from(text.replace(SYMBOL, "~"), "utf8"), "plan");
}

// Letters and numbers cannot delimit Markdown rows, headings or fences. A literal
// lookup checks the header and matching cells separately before interpreting words.
const ALNUM = pythonRegex(String.raw`[\p{L}\p{N}]`, "gu");
export function scanPlanText(
  text: string,
  literal = false,
): Pick<Plan, "lines" | "plain" | "span"> {
  requireDecisionText(literal ? text.replace(ALNUM, "_") : text);
  return planOf(text);
}

/** The oracle's `_atomic_text(expected=...)`: staged beside the plan, same mode, replaced only if unchanged. */
function writePlan(plan: Plan, lines: readonly string[]): void {
  replaceChecked(plan.path, plan.base, Buffer.from(lines.join(""), "utf8"), readBounded);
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
  let release: () => void;
  try {
    if (preview.lines !== undefined || preview.commit !== undefined) checkLockPath(path);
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

export { holdPlanLock } from "../../plan-catalog/lock.ts";

export function checkLockPath(planPath: string): void {
  deferOnUnsafeLock(planPath + ".items.lock.sqlite");
}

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
      writePlan(plan, edit.lines);
    } catch (error) {
      // A failure once the new plan is in place must not defer: Python would redo an edit that landed.
      if (bytes.equals(plan.base.bytes) || !isWritten(plan.path, bytes)) throw error;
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
