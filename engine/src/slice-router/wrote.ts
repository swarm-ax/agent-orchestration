import { randomUUID } from "node:crypto";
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

let checking = false;
/** `work`, which checks a stored result: it writes nothing but the caches it refreshes. */
export function checkStored<T>(work: () => T): T {
  checking = true;
  try {
    return withBeforeWrite(() => {
      throw new Error("a stored result is checked without writing");
    }, work);
  } finally {
    checking = false;
  }
}

/** `work`, which saves a cache. The check of a stored result may refresh it, as in Python. */
export function refreshCache(work: () => void): void {
  const prior = beforeWrite;
  if (checking) beforeWrite = undefined;
  try {
    work();
  } finally {
    beforeWrite = prior;
  }
}

let wrote = false;
let effects = 0;
/**
 * How many writes this process has marked, with the row ids it took and the locks it changed in a
 * batch. A step that leaves it unchanged can still be handed on.
 */
export const effectCount = (): number => effects;
export function countEffect(): void {
  effects++;
}
/** The id of a row. Taking one is an effect, since it cannot be given back. A rehearsed row takes none. */
export function newRowId(): string {
  if (rehearsed) return "0".repeat(32);
  countEffect();
  return randomUUID().replaceAll("-", "");
}
let target = "";
let created = new Map<string, boolean>();
let targets = new Set<string>();
/** The forge range a landing read (`vars(a)["_observed_range"]`), which a keyed receipt keeps. */
let forgeRange: unknown;
export function recordForgeRange(range: unknown): void {
  forgeRange = range;
}
export const recordedForgeRange = (): unknown => forgeRange;

const LEDGER_COMMANDS = new Set(["log", "select", "dispatch-check", "usage", "review-round"]);
const CAT_COMMANDS = new Set(["item", "decide", "pause", "resume", "plan", "tick", "snapshot"]);

let barred = false;
let rehearsed = false;
let trips = 0;

let inBatch = false;
/** Whether a step of a batch runs that can still be handed on whole. */
export const runsInBatch = (): boolean => inBatch;
/** Whether a cache may not be saved: ahead of admission, or in such a batch. */
export const savesNoCache = (): boolean => barred || rehearsed || inBatch;
export function runInBatch<T>(work: () => T): T {
  inBatch = true;
  try {
    return work();
  } finally {
    inBatch = false;
  }
}

let batched = false;
/** Whether a batch is being checked: then a writer must also hold after the other steps wrote. */
export const aheadOfBatch = (): boolean => batched;
export function beforeBatch<T>(check: () => T): T {
  batched = true;
  try {
    return check();
  } finally {
    batched = false;
  }
}

function trip(): never {
  trips++;
  throw new Error("nothing is written or locked ahead of admission");
}

/** Called before a lock file is opened: inside `beforeEffects` it may not be. */
export function markLock(): void {
  if (barred) trip();
}

/** Whether a step is only judged, ahead of its batch: then it may not even try a lock. */
export const judging = (): boolean => barred && !rehearsed;
/** Inside `rehearse` a lock is only assumed and no cache is written, so nothing is created. */
export const rehearsing = (): boolean => rehearsed;

let foresees = false;
/** Whether a landing is rehearsed past its forge: then it writes no state file either. */
export const foreseeing = (): boolean => foresees;

/** `beforeEffects` past the locks: what `work` answers before its first write. A handler that will leave
 * a call to Python says so here, even when it would hold a lock by then. With `landing` it also goes
 * past the state files and past each forge read that `orLikely` can foresee. */
export function rehearse<T>(work: () => T, landing = false): T | undefined {
  rehearsed = true;
  foresees = landing;
  try {
    return beforeEffects(work);
  } finally {
    rehearsed = false;
    foresees = false;
  }
}

/** What `ask` reads from a forge. A rehearsed landing asks nothing and takes the `likely` answer, so that
 * it finds what comes after the read. Without one the rehearsal ends there. */
export function orLikely<T>(ask: () => T, likely: () => T | undefined): T {
  if (!foresees) return ask();
  const seen = trips;
  try {
    return ask();
  } catch (error) {
    const answer = trips === seen ? undefined : likely();
    if (answer === undefined) throw error;
    trips = seen;
    return answer;
  }
}

/** Called before a landing starts a forge or a fetch: a keyed call reserves its key first. Only the
 * check of a stored result asks without one. */
export function markForge(): void {
  if (barred || rehearsed) trip();
  if (!checking) beforeWrite?.();
}

/**
 * What `work` answers before its first write or lock, or `undefined` when it gets that far.
 * @public Tests call it to prove that a defer comes before any lock. */
export function beforeEffects<T>(work: () => T): T | undefined {
  const [seen, prior] = [trips, barred];
  barred = !rehearsed;
  try {
    const answer = withBeforeWrite(trip, work);
    return trips === seen ? answer : undefined;
  } catch (error) {
    if (trips === seen) throw error;
    return undefined;
  } finally {
    // The check of a keyed call rehearses its handler inside another one.
    barred = prior;
    trips = seen;
    resetWrite();
  }
}

export function markWrite(path = ""): void {
  beforeWrite?.();
  effects++;
  wrote = true;
  if (path === "") return;
  target = path;
  targets.add(path);
}

/** `markWrite` for an atomic `syscall`: one that throws changed nothing, so the mark is undone. */
export function markAtomicWrite(path: string, syscall: () => void): void {
  const priorWrote = wrote;
  const priorTarget = target;
  markWrite(path);
  try {
    syscall();
  } catch (error) {
    effects--;
    wrote = priorWrote;
    target = priorTarget;
    throw error;
  }
}

/** The last named domain write in this guard, after its reservation succeeded. */
export function writeTarget(): string | undefined {
  return target === "" ? undefined : target;
}

/** `_record_output`: a file this call put in place, for a keyed call's receipt. A later replay may
 * find a `transient` one gone. */
export function recordOutput(path: string, transient = false): void {
  created.set(path, transient);
}
/** Those files, as a receipt lists them. */
export const recordedOutputs = (): { path: string; transient: boolean }[] =>
  [...created.keys()].sort().map((path) => ({ path, transient: created.get(path) === true }));

/** Every named domain write in this guard. */
export const writeTargets = (): string[] => [...targets];

export function resetWrite(): void {
  wrote = false;
  target = "";
  created = new Map();
  targets = new Set();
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
  // A provider request leaves no path to name; `check` reads the assets it would have updated.
  if (command === "probe") return `${SKILL_COMMAND} check`;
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
