import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";

import { SKILL_COMMAND } from "../skill-dir.ts";

type SyncMode = "none" | "row" | "all";
let beforeWrite: (() => void) | undefined;
let skippedSync: SyncMode = "none";

/** Which inner ledger fsyncs are deferred: `"all"` (durable barrier) or `"row"` (unkeyed durable). */
export const syncMode = (): SyncMode => skippedSync;

export function withSyncMode<T>(mode: SyncMode, work: () => T): T {
  const prior = skippedSync;
  skippedSync = mode;
  try {
    return work();
  } finally {
    skippedSync = prior;
  }
}

export function withBeforeWrite<T>(hook: () => void, work: () => T, deferSync = false): T {
  const run = (): T => {
    const prior = beforeWrite;
    beforeWrite = () => {
      try {
        hook();
      } catch (error) {
        // A handler may catch the abort and try another write. Keep that path closed.
        beforeWrite = () => {
          throw error;
        };
        throw error;
      }
      beforeWrite = undefined;
    };
    try {
      return work();
    } finally {
      beforeWrite = prior;
    }
  };
  return deferSync ? withSyncMode("all", run) : run();
}

let wrote = false;
let target = "";
let created: string[] = [];
/** Each named write, and whether a later replay may find it gone. */
let targets = new Map<string, boolean>();
/** The forge range a landing read: `vars(a)["_observed_range"]`, which a keyed receipt keeps. */
let forgeRange: unknown;

const LEDGER_COMMANDS = new Set(["log", "select", "dispatch-check", "usage", "review-round"]);
const CAT_COMMANDS = new Set(["item", "decide", "pause", "resume", "plan", "tick", "snapshot"]);

let barred = false;
let trips = 0;
let landing = false;
/** While a stored result is checked: whether the check asked a forge. */
let checking: { asked: boolean } | undefined;

/** Whether a landing's admission probe runs: it takes no lock and writes no file. */
export const probing = (): boolean => landing;

/** Called before a lock file is opened: inside `beforeEffects` it may not be. */
export function markLock(): void {
  if (!barred) return;
  trips++;
  throw new Error("nothing is written or locked ahead of admission");
}

/** What `work` answers before its first write or lock, or `undefined` when it gets that far. A
 * landing goes `through` its locks and state files untouched, up to a ledger row or a forge. */
export function beforeEffects<T>(work: () => T, through = false): T | undefined {
  const seen = trips;
  const prior = [barred, landing] as const;
  const range = forgeRange;
  barred = true;
  landing = through;
  try {
    const answer = withBeforeWrite(markLock, work);
    return trips === seen ? answer : undefined;
  } catch (error) {
    if (trips === seen) throw error;
    return undefined;
  } finally {
    [barred, landing] = prior;
    forgeRange = range;
  }
}

/** `work`, or `likely` where a landing's probe would ask the forge: the defers that follow a read
 * then come before it. An `undefined` likely answer ends the probe there. */
export function orLikely<T>(work: () => T, likely: () => T | undefined): T {
  if (!landing) return work();
  const seen = trips;
  try {
    return work();
  } catch (error) {
    const answer = trips === seen ? undefined : likely();
    if (answer === undefined) throw error;
    trips = seen;
    return answer;
  }
}

/** A check of a stored result that asked a forge and cannot answer: no other engine may ask again. */
export class ForgeAsked extends Error {}

/** `work`, which only checks a stored result: it may ask a forge and refresh state files, no more. */
export function checkOnly<T>(work: () => T | undefined): T | undefined {
  const seen: { asked: boolean } = { asked: false };
  checking = seen;
  try {
    const answer = withBeforeWrite(() => {
      throw new Error("a stored result is checked without writing");
    }, work);
    if (answer === undefined && seen.asked) throw new ForgeAsked();
    return answer;
  } catch (error) {
    throw seen.asked ? new ForgeAsked() : error;
  } finally {
    checking = undefined;
  }
}

export function markWrite(path = "", transient = false): void {
  beforeWrite?.();
  wrote = true;
  if (path === "") return;
  target = path;
  targets.set(path, transient);
}

/** A write a receipt does not name: an unlink, a lock file, or a file whose creator records it. */
export function markUnlink(path: string): void {
  beforeWrite?.();
  wrote = true;
  target = path;
}

/** Called before a state file changes. The check of a stored result refreshes them as Python does. */
export function markFile(path: string): void {
  if (!checking) beforeWrite?.();
  wrote = true;
  target = path;
}

/** Names a file for a receipt once it is in place: Python names none that a failure left out. */
export function recordFile(path: string, transient: boolean): void {
  targets.set(path, transient);
}

/** Called before a forge or a fetch runs: a keyed call reserves its key first, as Python does. */
export function markForge(): void {
  markLock();
  if (checking) checking.asked = true;
  else beforeWrite?.();
}

/** `markWrite` for an atomic `syscall`: one that throws changed nothing, so the mark is undone. */
export function markAtomicWrite(path: string, syscall: () => void): void {
  const priorWrote = wrote;
  const priorTarget = target;
  markWrite(path);
  try {
    syscall();
  } catch (error) {
    wrote = priorWrote;
    target = priorTarget;
    throw error;
  }
}

/** The last named domain write in this guard, after its reservation succeeded. */
export function writeTarget(): string | undefined {
  return target === "" ? undefined : target;
}

/** `_record_output`: a file this call created beside its target, for a keyed call's receipt. */
export function recordOutput(path: string): void {
  created.push(path);
}
export const recordedOutputs = (): readonly string[] => created;

/** Every named domain write in this guard, and whether it is transient. */
export const writeTargets = (): [string, boolean][] => [...targets];

export function recordForgeRange(range: unknown): void {
  forgeRange = range;
}
export const recordedForgeRange = (): unknown => forgeRange;

export function resetWrite(): void {
  wrote = false;
  target = "";
  created = [];
  targets = new Map();
  forgeRange = undefined;
}

function quote(value: string): string {
  if (value === "") return "''";
  for (let at = 0; at < value.length; at++) {
    const code = value.charCodeAt(at);
    const safe =
      (code >= 0x30 && code <= 0x39) ||
      (code >= 0x41 && code <= 0x5a) ||
      (code >= 0x61 && code <= 0x7a) ||
      code === 0x2d ||
      code === 0x2e ||
      code === 0x2f ||
      code === 0x3a ||
      code === 0x5f;
    if (!safe) return "'" + value.replaceAll("'", "'\"'\"'") + "'";
  }
  return value;
}

function flagValue(argv: readonly string[], name: string): string | undefined {
  const prefix = `${name}=`;
  for (let at = 1; at < argv.length; at++) {
    const token = argv[at] ?? "";
    if (token === "--") break;
    if (token === name) return argv[at + 1];
    if (token.startsWith(prefix)) return token.slice(prefix.length);
  }
  return undefined;
}

function operatorTurnCheck(argv: readonly string[]): string | undefined {
  const resource = flagValue(argv, "--resource");
  if (resource === undefined || resource === "") return undefined;
  const parts = ["orch.py", "operator-turn", "status", "--resource", quote(resource)];
  const stateDir = flagValue(argv, "--state-dir");
  if (stateDir !== undefined && stateDir !== "") parts.push("--state-dir", quote(stateDir));
  const assets = flagValue(argv, "--assets");
  if (assets !== undefined && assets !== "") parts.push("--assets", quote(assets));
  return parts.join(" ");
}

function realOf(path: string): string | undefined {
  try {
    return realpathSync.native(resolve(path));
  } catch {
    return undefined;
  }
}

// The assets path as `assets-path.ts` gives it. Importing that module (and `node:process`) would
// open stdin in every writer that loads this one, and a blocking read of fd 0 would then fail.
const assetsPath = (): string =>
  process.env.AGENT_ORCHESTRATION_ASSETS ??
  join(homedir(), ".config/agent-orchestration/assets.yaml");

/** The target is the assets file: named `assets.yaml`, or the file `--assets` or the assets path names. */
function isAssets(argv: readonly string[]): boolean {
  if (basename(target) === "assets.yaml") return true;
  const named = flagValue(argv, "--assets");
  return [named, assetsPath()].some((path) => path !== undefined && realOf(path) === target);
}

function checkCommand(command: string, argv: readonly string[]): string {
  if (command === "operator-turn") {
    const status = operatorTurnCheck(argv);
    if (status !== undefined) return status;
  }
  if (target !== "") {
    if (isAssets(argv)) return `${SKILL_COMMAND} check --assets ${quote(target)}`;
    if (LEDGER_COMMANDS.has(command) || target.endsWith(".jsonl"))
      return `tail -n 5 ${quote(target)}`;
    if (CAT_COMMANDS.has(command)) return `cat ${quote(target)}`;
    return `cat ${quote(target)}`;
  }
  if (LEDGER_COMMANDS.has(command)) return "orch.py history --last 5";
  return `orch.py ${command} --help`;
}

function singleLine(text: string): string {
  return text.replaceAll("\r", " ").replaceAll("\n", " ");
}

export function writeGuard(argv: readonly string[]): string | undefined {
  if (!wrote) return undefined;
  const command = argv[0] ?? "command";
  const where = target === "" ? "state" : singleLine(target);
  const check = singleLine(checkCommand(command, argv));
  return (
    `error: engine failed after writing ${where}; skipped Python fallback\n` +
    `action: run ${check} to check whether the write landed before repeating ${singleLine(command)}\n`
  );
}
