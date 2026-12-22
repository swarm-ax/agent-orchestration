import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

import { stateSpan, unfenced } from "../../commands-plans/plan-table.ts";
import type { PlansEnv as PlansBase } from "../../commands-plans/types.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { readStable, replaceChecked } from "../../plan-catalog/files.ts";
import { withPlanLock } from "../../plan-catalog/lock.ts";
import { findPython } from "../ops/turn-python.ts";
import { deferNow, handled, type CommandResult } from "../shared/result.ts";
import { isAbsent, requireNoAssetsOrLedger } from "../shared/sandbox.ts";

/** The caller's `env` only supplies `PATH`, to find the `python3` that holds the plan's flock. */
export type PlansEnv = PlansBase & { env: Readonly<Record<string, string | undefined>> };

const MAX_PLAN_BYTES = 4 * 1024 * 1024;
// A bare or relative path of plain segments: no `~`, `.`, `..`, empty or hidden segment, so
// `realpath` and `expanduser` cannot read the name any other way than the port does.
const SPELLING = pythonRegex(
  String.raw`^/?(?:[A-Za-z0-9_][A-Za-z0-9_.-]*/)*[A-Za-z0-9_][A-Za-z0-9_.-]*\Z`,
);
const SPACE_END = pythonRegex(String.raw`[\t-\r\x1c-\x20]+\Z`);

/** Python `str.rstrip()` for ASCII text. */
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

/**
 * The real path of an existing plan file the oracle would open for `--plan <name>`, or `undefined`
 * when nothing exists there (the refusal for a missing plan belongs to the caller). A link, a
 * directory, a special file, ENOTDIR or any other spelling defers.
 */
export function locate(env: PlansEnv, name: string): string | undefined {
  if (!SPELLING.test(name)) return undefined;
  const full = resolve(env.cwd, name);
  let info;
  try {
    info = lstatSync(full);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    return deferNow("plan unreadable for a reason other than absence");
  }
  if (!info.isFile()) deferNow("plan is a link or not a plain file");
  const path = join(realpathSync(dirname(full)), basename(full));
  if (!SPELLING.test(path)) deferNow("plan path needs Python");
  return path;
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

function readPlan(path: string): Plan {
  const base = readStable(path, readBounded);
  if (base.bytes.some((byte) => byte > 0x7f)) deferNow("non-ASCII plan");
  const lines = splitLines(base.bytes.toString("latin1"));
  const plain = unfenced(lines.map(withoutEnd));
  return { path, base, lines, plain, span: stateSpan(plain) };
}

/** The oracle's `_atomic_text(expected=...)`: staged beside the plan, same mode, replaced only if unchanged. */
function writePlan(plan: Plan, lines: readonly string[]): void {
  replaceChecked(plan.path, plan.base, Buffer.from(lines.join(""), "latin1"), readBounded);
}

/** What a plan edit decided: the command's result and, when the plan changes, its new lines. */
export type Edit = { result: CommandResult; lines?: readonly string[] | undefined };

/**
 * `withPlanLock` runs python3 for flock(2): without a regular, executable `python3` on an absolute
 * entry of the caller's PATH nothing may be created. (The lock helper itself still resolves
 * `python3` from this process's PATH: `plan-catalog/lock.ts` is outside this check.)
 */
function requirePython(env: PlansEnv): void {
  if (findPython(env.env) === undefined) deferNow("python3 is not on the caller's absolute PATH");
}

/** Python's `open(lock, "a+b")` as one atomic step: no link is followed, a FIFO or directory never opens. */
function createLock(lock: string): void {
  const flags = constants.O_RDWR | constants.O_APPEND | constants.O_CREAT;
  let fd: number;
  try {
    fd = openSync(lock, flags | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o666);
  } catch {
    return deferNow("lock is a link, a special file or not writable");
  }
  try {
    if (!fstatSync(fd).isFile()) deferNow("lock is not a plain file");
  } finally {
    closeSync(fd);
  }
}

/**
 * Decides `work` on an unlocked read first, so every deferral happens before anything is written.
 * Then, under the plan's Items lock (created as Python's `open(path, "a+b")` does), decides it again
 * on the locked read and replaces the plan only when `work` returned new lines.
 */
export function editPlan(env: PlansEnv, path: string, work: (plan: Plan) => Edit): CommandResult {
  work(readPlan(path));
  requirePython(env);
  createLock(`${path}.items.lock`);
  return withPlanLock(path, () => {
    const plan = readPlan(path);
    const edit = work(plan);
    if (edit.lines !== undefined) {
      const bytes = Buffer.from(edit.lines.join(""), "latin1");
      try {
        writePlan(plan, edit.lines);
      } catch (error) {
        // A failure once the new plan is in place must not defer: Python would redo an edit that landed.
        if (bytes.equals(plan.base.bytes) || !isWritten(path, bytes)) throw error;
        return handled(1, [
          `error: ${basename(path)} was updated but the update could not be confirmed`,
          "action: read the plan and rerun the command only if the change is missing",
        ]);
      }
    }
    return edit.result;
  });
}

function isWritten(path: string, bytes: Buffer): boolean {
  try {
    return readBounded(path).equals(bytes);
  } catch {
    return false;
  }
}
