/**
 * The shadow comparison under `hybrid` (#618): on a form that writes nothing, the engine handler
 * runs, then Python, and Python's answer is printed. The record keeps only the verdict; both outputs
 * are kept, locally, for a difference. A comparator error changes no answer.
 */
import { appendFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import type { Captured } from "../dispatcher.ts";
import { appendDay, ownDir, recordDir } from "./record.ts";
import type { Env } from "./router.ts";
import { noCheck } from "./stages.ts";

type Accepts = (argv: readonly string[]) => boolean;

const HISTORY_FLAGS: ReadonlySet<string> = new Set([
  "--ref",
  "--last",
  "--role",
  "--full",
  "--now",
]);
const every: Accepts = () => true;

/**
 * The closed list: forms where neither engine writes (`shadow.process.test.ts` proves it), with the
 * default rate, one call in `n`. `history` reads the whole ledger, so it is sampled.
 */
const FORMS: ReadonlyMap<string, { accepts: Accepts; n: number }> = new Map([
  ["classify", { accepts: every, n: 1 }],
  ["policy", { accepts: noCheck, n: 1 }],
  ["plan-check", { accepts: every, n: 1 }],
  ["operator-turn", { accepts: (argv: readonly string[]) => argv[0] === "status", n: 1 }],
  ["item", { accepts: (argv: readonly string[]) => argv[0] === "ready", n: 1 }],
  [
    "history",
    {
      accepts: (argv: readonly string[]) =>
        argv.every((arg) => !arg.startsWith("-") || HISTORY_FLAGS.has(arg.split("=")[0] ?? "")),
      n: 10,
    },
  ],
]);

function shadowed([command = "", ...argv]: readonly string[]): boolean {
  return FORMS.get(command)?.accepts(argv) === true;
}

/** An engine run over this many milliseconds pauses its command's comparison for `PAUSE`. */
const SLOW = 250;
const PAUSE = 24 * 3600 * 1000;
/** Characters of each stream kept for a difference; a day's file is bounded like the record's. */
const KEPT = 65_536;

function marker(env: Env, command: string): string | undefined {
  const dir = recordDir(env);
  return dir === undefined ? undefined : join(dir, `engine-shadow-slow-${command}`);
}

/**
 * Could reading this argument consume what Python would read: stdin, a pipe, a device, or a
 * `/dev` or `/proc` name, which another process resolves to another file? `/dev/shm` holds
 * ordinary files, so it is judged by what is there.
 */
function consumable(arg: string, cwd: string): boolean {
  const value = arg.startsWith("-") ? arg.slice(arg.indexOf("=") + 1) : arg;
  if (value === "-") return true;
  const path = resolve(cwd, value);
  const under = (root: string) => `${path}/`.startsWith(root);
  if (under("/proc/") || (under("/dev/") && !under("/dev/shm/"))) return true;
  const info = statSync(path, { throwIfNoEntry: false });
  return info !== undefined && !info.isFile() && !info.isDirectory();
}

/** Whether to compare this call. `AO_ENGINE_SHADOW`: `0` is off, `N` compares one call in `N`. */
export function due(env: Env, argv: readonly string[], cwd: string, random: () => number): boolean {
  try {
    // Without the record a comparison counts nothing.
    if (env.AO_ENGINE_RECORD === "0" || !shadowed(argv)) return false;
    const [command = "", ...args] = argv;
    const rate = env.AO_ENGINE_SHADOW ?? "";
    const n = rate === "" ? (FORMS.get(command)?.n ?? 1) : Number(rate);
    if (!(Number.isInteger(n) && n > 0 && random() * n < 1)) return false;
    const slow = marker(env, command);
    if (slow === undefined) return false;
    const paused = statSync(slow, { throwIfNoEntry: false });
    if (paused !== undefined && Date.now() - paused.mtimeMs < PAUSE) return false;
    return !args.some((arg) => consumable(arg, cwd));
  } catch {
    return false;
  }
}

export type Verdict = "same" | "different" | "unstable";

/** The engine's answer and the milliseconds it took. */
interface Answer {
  exitCode: number;
  stdout: string;
  stderr: string;
  ms: number;
}

const same = (a: Captured, b: Captured): boolean =>
  a.code === b.code && a.stdout.equals(b.stdout) && a.stderr.equals(b.stderr);

const kept = (code: number, stdout: string, stderr: string) => ({
  exit: code,
  stdout: stdout.slice(0, KEPT),
  stderr: stderr.slice(0, KEPT),
});

function judge(
  env: Env,
  argv: readonly string[],
  cwd: string,
  engine: Answer,
  first: Captured,
  python: () => Captured | undefined,
): Verdict | undefined {
  const printed = {
    code: engine.exitCode,
    stdout: Buffer.from(engine.stdout),
    stderr: Buffer.from(engine.stderr),
  };
  if (same(first, printed)) return "same";
  const again = python();
  if (again === undefined) return undefined;
  if (!same(first, again)) return "unstable";
  try {
    const dir = recordDir(env);
    if (dir !== undefined) {
      const line = {
        v: 1,
        at: new Date().toISOString(),
        argv,
        cwd,
        python: kept(first.code, first.stdout.toString(), first.stderr.toString()),
        engine: kept(engine.exitCode, engine.stdout, engine.stderr),
      };
      appendDay(dir, line.at, ".diffs.jsonl", JSON.stringify(line) + "\n");
    }
  } catch {
    // Fail open: the verdict still counts.
  }
  return "different";
}

/** Pauses the comparison of `command` after an engine run that took too long. */
export function noteSlow(env: Env, command: string, ms: number): void {
  if (ms <= SLOW) return;
  try {
    const slow = marker(env, command);
    if (slow !== undefined && ownDir(dirname(slow)))
      appendFileSync(slow, `${ms}\n`, { mode: 0o600 });
  } catch {
    // The next call is compared again.
  }
}

export interface Comparison {
  env: Env;
  argv: readonly string[];
  cwd: string;
  engine: Answer;
  python: () => Captured | undefined;
  /** Returns the exit code when it is no longer `python`'s: its output had to be produced again. */
  print: (stdout: Buffer, stderr: Buffer) => number | undefined;
}

/** Prints Python's answer and judges it; `undefined`, having printed nothing, if it cannot run. */
export function compare(
  run: Comparison,
): { exit: number; verdict: Verdict | undefined } | undefined {
  const { env, argv, cwd, engine, python } = run;
  noteSlow(env, argv[0] ?? "", engine.ms);
  const first = python();
  if (first === undefined) return undefined;
  const exit = run.print(first.stdout, first.stderr) ?? first.code;
  let verdict: Verdict | undefined;
  try {
    verdict = judge(env, argv, cwd, engine, first, python);
  } catch {
    verdict = undefined;
  }
  return { exit, verdict };
}
