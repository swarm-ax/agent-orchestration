// One fleet supervisor run over its plans dirs (#615 S3b; settings and kill switches in
// supervise.ts). Per dir, in the configured order, a dir reached twice (a symlink alias) once:
// take the operator turn `fleet-supervisor:<sha256(realpath)[:16]>` (turn.ts), then under S2a's
// tick lock read the inputs through the plan index, evaluate once with Python's caps, deliver and
// record as S2a does, advance the observer cursor (cursor.ts), and release the turn.
// - A turn held elsewhere skips the dir with a note naming its holder; the turn's fingerprint is
//   the index file's stamp, so only a rewrite by someone else shows as drift.
// - Envelopes go only to a plan's Owner thread: a block without an owner is still claimed, as
//   Python claims it, but wakes nobody.
// - The clock moving back more than 5 minutes from the dir's last `observed_at` skips that dir,
//   writing nothing, until the clock catches up (a deliberate difference from Python, #615).
// - A missing plans dir is a note; a dir that fails (its path, a state file, its turn) adds one
//   `<dir>: <repair>`, for its first failure, to `errors`, and the other dirs still run.
// - Each turn is taken and released at the tick instant plus the run's wall time so far, so a run
//   that outlasts the TTL keeps the expired lease with a note; the next run takes it over, audited.
import { createHash } from "node:crypto";
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { join } from "node:path";

import { advanceCursor, readCursor, writeCursor, type CursorRow } from "./cursor.ts";
import type { SupervisionEnvelope } from "./envelope.ts";
import { indexPlans } from "./plan-index.ts";
import { evaluateDir, readInputs, record, type Ready, type TickOptions } from "./run.ts";
import { NotRegularFile, underLock } from "./state.ts";
import { parseInstant, shown, type Instant } from "./text.ts";
import { TurnError, TurnExpired, acquireTurn, releaseTurn, type HeldTurn } from "./turn.ts";

const BACK_MICROS = 5 * 60 * 1_000_000;

export interface FleetOptions extends TickOptions {
  /** `supervise --rebuild-index`: parse every plan again. */
  rebuildIndex?: boolean;
  /** Wall-clock milliseconds, timing each turn from the run's start; Date.now unless injected. */
  clock?: () => number;
}

interface FleetStats {
  dirs: number;
  plans: number;
  /** Plan files read and parsed this run; a warm index reads only changed files. */
  read: number;
  parsed: number;
}

export interface FleetRun {
  status: "fleet";
  envelopes: SupervisionEnvelope[];
  notes: string[];
  /** `<dir>: <repair>` for each dir that failed, its first failure only. */
  errors: string[];
  stats: FleetStats;
}

export interface Context {
  options: FleetOptions;
  ready: Ready & { now: Instant };
  /** `<assets dir>/operator-turns`. */
  turns: string;
  ttl: number;
  /** `supervisor:<pid>@<host hash>`. */
  owner: string;
  /** The clock (`options.clock`) when the run started. */
  started: number;
  run: FleetRun;
  /** `waiting-external` claim keys already emitted by an earlier dir in this run. */
  emittedExternal?: Set<string>;
  /** Threads that own a plan in any dir of this fleet run. */
  fleetOwnedThreads?: Set<string>;
}

export const sha256 = (text: string): string =>
  createHash("sha256").update(text, "utf8").digest("hex");

/** The index file's stamp: the turn's fingerprint, so a rewrite by anyone else shows as drift. */
function stampOf(path: string): string | null {
  const info = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  return info === undefined ? null : `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}`;
}

/** Read, evaluate, deliver, record and advance the cursor of one dir; the index stamp after. */
function tickDir(dir: string, ctx: Context): string | null {
  const { options, ready, run } = ctx;
  const { settings, now } = ready;
  const index = join(dir, ".supervision.index.json");
  const read = readInputs(dir, options.snapshot, settings.maxChars, () => {
    const found = indexPlans(dir, {
      maxChars: settings.maxChars,
      home: options.home,
      rebuild: options.rebuildIndex === true,
    });
    run.stats.plans += found.plans.length;
    run.stats.read += found.read;
    run.stats.parsed += found.parsed;
    return { plans: found.plans, notes: found.notes, unparsed: found.unparsed };
  });
  const after = stampOf(index);
  if ("status" in read) {
    run.errors.push(`${dir}: ${read.action}`);
    return after;
  }
  const last = parseInstant(read.claims.observed);
  if (last !== undefined && now.micros < last.micros - BACK_MICROS) {
    const from = shown(read.claims.observed ?? "", 40);
    run.notes.push(`clock moved back from ${from}; skipping until it catches up`);
    return after;
  }
  const emitted = ctx.emittedExternal;
  if (emitted !== undefined && emitted.size > 0) {
    const day = read.claims.days;
    for (const key of emitted) if (!Object.hasOwn(day, key)) day[key] = now.iso.slice(0, 10);
  }
  const result = evaluateDir(read, settings, now, ready.assets, ctx.fleetOwnedThreads);
  if (result === undefined) return after;
  run.notes.push(...read.snapshot.notes, ...read.notes);
  const done = record(dir, read, result, settings, now, (envelope) => envelope.recipient !== null);
  if ("status" in done) {
    run.errors.push(`${dir}: ${done.action}`);
    return after;
  }
  if (emitted !== undefined) {
    for (const block of result.evaluation.selected) {
      if (block.owner !== null && block.key.startsWith('[null, "waiting-external",'))
        emitted.add(block.key);
    }
  }
  run.envelopes.push(...done.sent);
  const rows: CursorRow[] = [];
  for (const alert of result.evaluation.alerts) {
    const { plan, item, thread, classification } = alert;
    rows.push({ plan, item, thread, classification });
  }
  for (const plan of read.unparsed)
    rows.push({ plan, item: null, thread: null, classification: "unparsed" });
  const stored = readCursor(dir);
  if (stored.note !== undefined) run.notes.push(stored.note);
  const next = advanceCursor(stored.cursor, rows, now.iso);
  if (next.changed || stored.note !== undefined) writeCursor(dir, next.cursor);
  return after;
}

type Outcome = "ok" | "failed" | "aborted";

/** Give the turn back at `releaseMs`; a note when it was broken, taken over or had expired. */
function release(turn: HeldTurn, outcome: Outcome, fingerprint: string | null, releaseMs: number) {
  try {
    return releaseTurn(turn, outcome, fingerprint, releaseMs);
  } catch (error) {
    if (error instanceof TurnExpired) return error.message;
    throw error;
  }
}

function superviseDir(dir: string, real: string, ctx: Context): void {
  const { run, ready } = ctx;
  const resource = `fleet-supervisor:${sha256(real).slice(0, 16)}`;
  const before = stampOf(join(dir, ".supervision.index.json"));
  const clock = ctx.options.clock ?? Date.now;
  const at = (): number => Math.floor(ready.now.micros / 1000) + Math.max(0, clock() - ctx.started);
  const request = { dir: ctx.turns, resource, owner: ctx.owner, operation: "tick" };
  const got = acquireTurn({ ...request, ttlSeconds: ctx.ttl, fingerprint: before, nowMs: at() });
  if ("refused" in got) {
    run.notes.push(`skipped; supervisor turn for ${dir} ${got.refused}`);
    return;
  }
  let outcome: Outcome = "failed";
  let expected = before;
  const failures = run.errors.length;
  try {
    const ran = underLock(dir, () => tickDir(dir, ctx));
    if (ran === "busy" || ran === "missing") outcome = "aborted";
    else if (ran === "unwritable") run.errors.push(`${dir}: make it a writable directory`);
    else [outcome, expected] = [run.errors.length > failures ? "failed" : "ok", ran];
  } finally {
    const now = stampOf(join(dir, ".supervision.index.json"));
    const note = release(got.turn, outcome, now === expected ? before : now, at());
    if (note !== undefined) run.notes.push(note);
  }
}

const errno = (error: unknown): unknown => (error as NodeJS.ErrnoException).code;
const REMOVE = "remove it from preferences.fleet.supervisor_plans_dirs";

/** The repair for an operational failure of one dir; a bug is thrown again. */
function repairOf(error: unknown): string {
  if (error instanceof TurnError || error instanceof NotRegularFile) return error.message;
  const code = errno(error);
  if (typeof code !== "string") throw error;
  return `restore access to it and its supervisor files, or ${REMOVE} (${code})`;
}

/** Supervise each dir once; a dir's first operational failure is `<dir>: <repair>` in `errors`. */
export function superviseAll(ctx: Context, dirs: readonly string[]): FleetRun {
  ctx.emittedExternal ??= new Set();
  const owned = (ctx.fleetOwnedThreads ??= new Set());
  const seen = new Set<string>();
  for (const dir of dirs) {
    try {
      const real = realpathSync(dir);
      if (seen.has(real)) continue;
      seen.add(real);
      for (const plan of indexPlans(dir, {
        maxChars: ctx.ready.settings.maxChars,
        home: ctx.options.home,
        write: false,
      }).plans) {
        if (plan.owner !== null && plan.owner !== "") owned.add(plan.owner);
      }
    } catch {
      // Operational errors are reported per dir in the main pass below.
    }
  }
  const done = new Set<string>();
  for (const dir of dirs) {
    const failures = ctx.run.errors.length;
    try {
      const real = realpathSync(dir);
      if (done.has(real)) continue;
      done.add(real);
      ctx.run.stats.dirs += 1;
      superviseDir(dir, real, ctx);
    } catch (error) {
      const repair = `${dir}: ${repairOf(error)}`;
      if (errno(error) === "ENOENT" && !existsSync(dir))
        ctx.run.notes.push(`plans dir ${dir} does not exist; create it or ${REMOVE}`);
      else if (ctx.run.errors.length === failures) ctx.run.errors.push(repair);
    }
  }
  return ctx.run;
}
