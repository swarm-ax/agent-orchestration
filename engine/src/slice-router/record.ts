/**
 * The local record of routed calls under `hybrid` (#618): one JSON line per call, names only. Every
 * string written comes from a fixed list here, so no argument value, path or id can reach the file.
 * A record error changes nothing: no output, no exit code, no routing. Line schema: README.md.
 */
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  renameSync,
  rmSync,
  writeSync,
} from "node:fs";
import { dirname, isAbsolute, join } from "node:path";

import type { Env } from "./router.ts";
import { approved } from "./stages.ts";

/** A guard older than this was left by a dead process. */
const GUARD_STALE_MS = 60_000;

/** A file of this size is renamed to `.1`, replacing the older one, so two files are the most. */
const RECORD_LIMIT = 1024 * 1024;

const APPEND =
  constants.O_WRONLY |
  constants.O_CREAT |
  constants.O_APPEND |
  constants.O_NOFOLLOW |
  constants.O_NONBLOCK;

/** Every flag `orch.py` declares. */
const FLAGS = `abandon-dispatch ack-version active-incident actor adapter add adjudicate after all
apply approved assets at attestation author author-role available base below-tier branch brief
brief-role bulk by by-ref by-skill-version calendar calibration candidates cap capabilities catalog
cause change-approved check check-brief check-plan children claim clear-followup close-and-redesign
closed-issue codex-profile compare complete-event complexity consequences context context-model
context-tokens context-window conversation-language coordination current cursor defer-rows
deleted-path delta-from deps design-block diff-base digest dirty dispatch doc-review done dry-run due
effective effort entry estimate event event-file event-id evidence exceptions exclude-provider
exhausted-threshold expect expect-pr expected expected-hours expire fail-on-low failure-class
failure-stage fallback fields file final-review finding-class findings fingerprint forge-adapter
forge-repo forge-state fresh from from-report full gates group handback harness head help
hide-amounts idempotency-key if-due implementer init input issue issue-body item json kind known
land landed landing-lane last ledger limit lockfile long-running low-threshold managed map-from
max-files max-kb max-lines merge-from merge-method migrate mine model models multi-item needs
needs-owner new new-path no-conversations no-needs-owner no-probe note now nudge observation-until
observed on-recovery only operation out outcome override owner owner-approved owner-steers
owner-thread pacing parent paths pay-per-use-approved phase phases plan plan-exception plans-dir
pool-busy pool-cap pr-head prefer-family previous-discovery print-brief prompt provider provisional
publish quality quality-events query queue-confirmation reason rebase-from receipt reconcile ref
refresh refresh-from reject rekey release remote repair replace-thread repo repo-dir repo-name
report requested resolves resource restore result resume resumed retire retry-removed reuse
revert-sha review-required reviewer revision risk role rows rubric run-id run-resume schedule
seconds select selection self service-tier session sessions severity signature since size skip
skip-incomplete snapshot source spec stacked stale state state-db state-dir status stop surface
surface-rule target target-repo task text-only thread thread-harness to token token-file ttl-seconds
ui uncertainty unflagged unlinked upstream upstream-issue usage user-hold verification version
wait-checks window-approved worker-run write-receipt`;
const flagNames = new Set(FLAGS.split("\n").flatMap((line) => line.split(" ")));

const SUBCOMMANDS: ReadonlyMap<string, readonly string[]> = new Map([
  ["operator-turn", ["status", "verify", "acquire", "renew", "release", "break", "run"]],
  ["item", ["ready", "handoff", "sync", "lifecycle"]],
  ["plan", ["close", "reopen"]],
]);

/** The defer reasons that are fixed text; anything else may embed input and becomes `other`. */
const REASONS: ReadonlySet<string> = new Set([
  // The router and the dispatchers.
  "stage not approved",
  "explicit override",
  "invalid override",
  "home directory unknown",
  "git unavailable for the checkout root",
  // The handlers of the approved stages.
  "--now form needs Python",
  "--repo is not a directory",
  "High risk diagnostics",
  "Known failures diagnostics or Python re",
  "a parent segment needs Python's realpath",
  "argparse choice",
  "argparse decides",
  "check verification",
  "directory flag",
  "directory spelling",
  "duplicate JSON key",
  "escaped NUL in JSON",
  "exclusive modes",
  "expiry form needs Python",
  "flag needs argparse",
  "flag value",
  "lease JSON needs Python",
  "lock path needs Python",
  "non-ASCII output",
  "non-ASCII text",
  "non-finite JSON number",
  "path spelling needs Python",
  "plan changed or read short",
  "plan is not a plain file of sane size",
  "plan unreadable for a reason other than absence",
  "positional after a flag",
  "repair line names orch.py",
  "repeated flag",
  "retro lane",
  "retro lane glob",
  "retro lanes",
  "state on disk",
  "strict policy options",
  "the time zone needs Python",
  "typed policy field",
  "unknown policy option",
  "unreadable policy text is Python's",
]);

function bucket(reason: string): string {
  if (REASONS.has(reason)) return reason;
  if (reason.startsWith("handler failed:")) return "handler failed";
  return reason.endsWith("; Node 26 runtime unavailable") ? "Node 26 unavailable" : "other";
}

/** The names of the flags before `--`; a word that is not a declared flag is `--?`. */
function flagsOf(args: readonly string[]): string[] {
  const names: string[] = [];
  for (const arg of args) {
    if (arg === "--") break;
    if (!arg.startsWith("-")) continue;
    const name = arg.split("=")[0] ?? "";
    names.push(name.startsWith("--") && flagNames.has(name.slice(2)) ? name : "--?");
  }
  return names;
}

/** `$XDG_STATE_HOME` (else `~/.local/state`), or `undefined` when neither names an absolute path. */
function recordPath(env: Env): string | undefined {
  const xdg = env.XDG_STATE_HOME ?? "";
  const home = env.HOME ?? "";
  const state = isAbsolute(xdg) ? xdg : isAbsolute(home) ? join(home, ".local", "state") : "";
  return state === "" ? undefined : join(state, "agent-orchestration", "engine-calls.jsonl");
}

/** Opens `path` for appending, never through a link and never blocking; `-1` unless it is a file. */
function openRecord(path: string): { fd: number; size: number; ino: number } {
  const fd = openSync(path, APPEND, 0o600);
  const info = fstatSync(fd);
  if (info.isFile()) return { fd, size: info.size, ino: info.ino };
  closeSync(fd);
  return { fd: -1, size: 0, ino: 0 };
}

const guardOf = (path: string, ino: number, turn: number) => `${path}.rotating-${ino}-${turn}`;

/**
 * Takes the exclusive right to rename the full file `ino`, without waiting: the turn whose guard was
 * created, or `-1` while a live process holds one. A dead holder's guard is passed over, never
 * removed, so two callers cannot both take its place.
 */
function claim(path: string, ino: number): number {
  for (let turn = 0; ; turn++) {
    const guard = guardOf(path, ino, turn);
    try {
      closeSync(openSync(guard, "wx", 0o600));
      return turn;
    } catch (error) {
      // Any other failure (an unwritable folder) drops the line: the file could never be rotated.
      if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
      // A guard already gone was released by the process that rotated.
      const held = lstatSync(guard, { throwIfNoEntry: false });
      if (held === undefined || Date.now() - held.mtimeMs < GUARD_STALE_MS) return -1;
    }
  }
}

/** Renames the full file `ino` to `.1`, unless another process is doing it or already has. */
function rotate(path: string, ino: number): boolean {
  const turn = claim(path, ino);
  if (turn === -1) return false;
  try {
    // Only the guard's holder renames this file, so it cannot move between the look and the rename.
    if (lstatSync(path, { throwIfNoEntry: false })?.ino === ino) renameSync(path, `${path}.1`);
    return true;
  } finally {
    for (let at = 0; at <= turn; at++) rmSync(guardOf(path, ino, at), { force: true });
  }
}

function append(path: string, line: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const first = openRecord(path);
  let fd = first.fd;
  if (fd === -1) return;
  try {
    // While another process rotates, the line goes to the full file, which `.1` keeps. The open
    // descriptor keeps its inode number from being reused until then.
    if (first.size >= RECORD_LIMIT && rotate(path, first.ino)) {
      const next = openRecord(path).fd;
      closeSync(fd);
      fd = next;
    }
    if (fd === -1) return;
    fchmodSync(fd, 0o600);
    writeSync(fd, line);
  } finally {
    if (fd !== -1) closeSync(fd);
  }
}

/** How the call ended: the exit code the engine answered with, or why it left the call to Python. */
export type Outcome = { exit: number } | { defer: string };

interface Row {
  v: 1;
  at: string;
  command: string;
  sub: string | undefined;
  flags: string[];
  stage: 1 | null;
  exit: number | undefined;
  defer: string | undefined;
  ms: number;
}

export function recordCall(
  env: Env,
  argv: readonly string[],
  started: number,
  outcome: Outcome,
): void {
  if (env.AO_ENGINE_RECORD === "0") return;
  try {
    const path = recordPath(env);
    if (path === undefined) return;
    const [command = "", ...args] = argv;
    const row: Row = {
      v: 1,
      at: new Date().toISOString(),
      command,
      sub: SUBCOMMANDS.get(command)?.find((name) => name === args[0]),
      flags: flagsOf(args),
      stage: approved(argv) ? 1 : null,
      exit: "exit" in outcome ? outcome.exit : undefined,
      defer: "defer" in outcome ? bucket(outcome.defer) : undefined,
      ms: Math.max(0, Date.now() - started),
    };
    append(path, JSON.stringify(row) + "\n");
  } catch {
    // Fail open: the record is never worth a changed answer.
  }
}
