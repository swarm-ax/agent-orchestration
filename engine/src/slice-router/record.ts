/**
 * The local record of routed calls under `hybrid` (#618): one JSON line per call, names only. Every
 * string written comes from the fixed registries, so no argument value, path or id can reach the file.
 * A record error changes nothing: no output, no exit code, no routing. Line schema: README.md.
 */
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeSync,
} from "node:fs";
import { isAbsolute, join } from "node:path";

import { LockMeter } from "../commands/review/reviews-lock.ts";
export {
  noteHandlerError,
  resetHandlerError,
  takeHandlerError,
} from "../commands/shared/handler-error.ts";
import { pythonRegex } from "../parity/regex.ts";
import { skillFile } from "../skill-dir.ts";
import { STATIC_REASON_LINES } from "./record-reason-catalog.ts";
import type { Env } from "./router.ts";
import type { Verdict } from "./shadow.ts";
import { approved } from "./stages.ts";

export { LockMeter };

/** A day's file takes no more lines from this size on; concurrent writers may each add one over. */
const DAY_LIMIT = 1024 * 1024;

/** A row is one short line; a longer one (hundreds of flags) is not recorded. */
const LINE_LIMIT = 4096;

/** Day files older than this many days are deleted. */
const KEEP_DAYS = 30;

/** Never through a link, and never waiting on a FIFO. */
const APPEND =
  constants.O_WRONLY |
  constants.O_CREAT |
  constants.O_APPEND |
  constants.O_NOFOLLOW |
  constants.O_NONBLOCK;

const DAY_FILE = pythonRegex(String.raw`^engine-calls-[0-9]{4}-[0-9]{2}-[0-9]{2}\.jsonl$`);
const SKILL_VERSION = pythonRegex(String.raw`^ {2}version: *"([0-9]+\.[0-9]+\.[0-9]+)"\s*\Z`);
let cachedVersion: { value: string | undefined } | undefined;

/** The installed skill's `SKILL.md` version, cached once per process; `undefined` if unavailable. */
function skillVersion(): string | undefined {
  if (cachedVersion !== undefined) return cachedVersion.value;
  let value: string | undefined;
  try {
    const [first, ...lines] = readFileSync(skillFile("SKILL.md"), "utf8").split("\n");
    for (const line of first?.trim() === "---" ? lines : []) {
      if (line.trim() === "---") break;
      const found = SKILL_VERSION.exec(line)?.[1];
      if (found !== undefined) {
        value = found;
        break;
      }
    }
  } catch {
    value = undefined;
  }
  cachedVersion = { value };
  return value;
}
/** A day's record file or the file of its shadow differences: what expires. */
const EXPIRING = pythonRegex(
  String.raw`^engine-calls-[0-9]{4}-[0-9]{2}-[0-9]{2}(\.diffs)?\.jsonl$`,
);

/** Every flag `orch.py` declares. */
const FLAGS = `abandon-dispatch ack-version active-incident actor adapter add adjudicate after all
apply approved assets at attestation author author-role available base below-tier branch brief
brief-role bulk by by-ref by-skill-version calendar calibration candidates cap capabilities catalog
cause change-approved check check-brief check-plan children claim clear-followup close-and-redesign
closed-issue codex-profile compare complete-event complexity consequences context context-model
context-tokens context-window conversation-language coordination current cursor defer-rows
deleted-path delta-from deps design-block diff-base digest dirty dispatch doc-review done dry-run due
effective effort entry estimate event event-file event-id evidence exceptions exclude-provider
executed-model exhausted-threshold expect expect-pr expected expected-hours expire fail-on-low
failure-class failure-stage fallback fields file final-review finding-class findings fingerprint
forge-adapter forge-repo forge-state fresh from from-report full gates group handback harness head
help hide-amounts idempotency-key if-due implementer init input issue issue-body item json kind known
land landed landing-lane last ledger limit lockfile long-running low-threshold managed map-from
max-files max-kb max-lines merge-from merge-method migrate mine model models multi-item needs
needs-owner new new-path no-conversations no-needs-owner no-probe note now nudge observation-until
observed on-recovery only operation out outcome override owner owner-approved owner-steers
owner-thread pacing parent paths pay-per-use-approved phase phases plan plan-exception plan-ref
plans-dir pool-busy pool-cap pr-head prefer-family previous-discovery print-brief prompt provider
provisional publish quality quality-events query queue-confirmation reason rebase-from receipt
reconcile ref refresh refresh-from reject rekey release remote repair replace-thread repo repo-dir
repo-name report requested resolves resource restore result resume resumed retire retry-removed reuse
revert-sha review-required reviewer revision risk role rows rubric run-id run-resume schedule seconds
select selection self service-tier session sessions severity signature since size skip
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

/**
 * The subcommand a record names for `command args`, as the counts key a form.
 *
 * @public
 */
export const subcommandOf = (command: string, args: readonly string[]): string | undefined =>
  SUBCOMMANDS.get(command)?.find((name) => name === args[0]);

/** The defer reasons that are fixed text; anything else may embed input and becomes `other`. */
const REASONS: ReadonlySet<string> = new Set([
  // The router and the dispatchers.
  "stage not approved",
  "form not proven",
  "explicit override",
  "invalid override",
  "home directory unknown",
  "git unavailable for the checkout root",
  "not a Slice B command",
  "scope --idempotency-key needs Python",
  "scope --task needs Python",
  "scope compatibility warning needs Python",
  "scope criss-cross history needs Python",
  "scope diff needs Python",
  "scope implementation receipt needs Python",
  "scope invalid --expect glob needs Python",
  "scope unsafe base needs Python",
  // The handlers of the approved stages.
  "--now form needs Python",
  "--repo is not a directory",
  "--repo spelling needs Python",
  "High risk diagnostics",
  "Known failures diagnostics or Python re",
  "a parent segment needs Python's realpath",
  "argparse choice",
  "argparse decides",
  "assets markup needs Python",
  "assets structure needs Python",
  "directory flag",
  "directory spelling",
  "duplicate JSON key",
  "escaped NUL in JSON",
  "exclusive modes",
  "expiry form needs Python",
  "flag needs argparse",
  "flag value",
  "lease JSON needs Python",
  "link target needs Python",
  "local catalog needs Python",
  "lock path needs Python",
  "non-ASCII output",
  "non-ASCII text",
  "non-finite JSON number",
  "observed binding needs Python",
  "observed or resumed",
  "observed settings need Python",
  "provider aliases",
  "path spelling needs Python",
  "plan changed or read short",
  "plan is not a plain file of sane size",
  "plan unreadable for a reason other than absence",
  "malformed ledger.repo_aliases",
  "non-ASCII repository alias",
  "positional after a flag",
  "repair line names orch.py",
  "repeated flag",
  "retro lane",
  "retro lane glob",
  "retro lanes",
  "state on disk",
  "strict policy options",
  "text needs Python",
  "the time zone needs Python",
  "typed policy field",
  "unknown policy option",
  "unreadable policy text is Python's",
]);

let staticReasons: ReadonlySet<string> | undefined;
const WRAPPERS = ["capacity cooldowns: ", "follow-ups: ", "reviewer selection: "];

/** @public */
export function recordedDeferReason(reason: string): string {
  if (reason.startsWith("handler failed:")) return "handler failed";
  if (reason.endsWith("; Node 26 runtime unavailable")) return "Node 26 unavailable";
  if (reason.startsWith("reviewer selection: cannot read ")) return "catalog-unreadable";
  if (REASONS.has(reason)) return reason;
  staticReasons ??= new Set(
    JSON.parse(`[${STATIC_REASON_LINES.split("\n").filter(Boolean).join(",")}]`) as string[],
  );
  if (staticReasons.has(reason)) return reason;
  const prefix = WRAPPERS.find((part) => reason.startsWith(part));
  if (prefix === undefined) return "other";
  const fixed = reason.slice(prefix.length);
  return REASONS.has(fixed) || staticReasons.has(fixed) ? fixed : "other";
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

/** Under `$XDG_STATE_HOME` (else `~/.local/state`); `undefined` when neither is absolute. */
export function recordDir(env: Env): string | undefined {
  const xdg = env.XDG_STATE_HOME ?? "";
  const home = env.HOME ?? "";
  const state = isAbsolute(xdg) ? xdg : isAbsolute(home) ? join(home, ".local", "state") : "";
  return state === "" ? undefined : join(state, "agent-orchestration", "engine-calls");
}

/** True when `<state>/agent-orchestration` already exists (for `_AO_RELEASED=1` recording). */
export function recordStateExists(env: Env): boolean {
  const xdg = env.XDG_STATE_HOME ?? "";
  const home = env.HOME ?? "";
  const state = isAbsolute(xdg) ? xdg : isAbsolute(home) ? join(home, ".local", "state") : "";
  try {
    return (
      state !== "" &&
      lstatSync(join(state, "agent-orchestration"), { throwIfNoEntry: false }) !== undefined
    );
  } catch {
    return false;
  }
}

/** Creates `dir` private; an existing one is used only as the writer made it: never re-moded. */
export function ownDir(dir: string): boolean {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const info = lstatSync(dir);
  return info.isDirectory() && info.uid === process.getuid?.() && (info.mode & 0o777) === 0o700;
}

const dayStem = (at: string): string => `engine-calls-${at.slice(0, 10)}`;

function prune(dir: string, now: string): void {
  const oldest = new Date(Date.parse(now.slice(0, 10)) - KEEP_DAYS * 86_400_000);
  const first = dayStem(oldest.toISOString());
  for (const name of readdirSync(dir))
    if (EXPIRING.test(name) && name.slice(0, first.length) < first)
      rmSync(join(dir, name), { force: true });
}

/**
 * One `O_APPEND` write to the file `engine-calls-<day of at><suffix>` in an own folder, unless that
 * file is full; a file's first line also deletes the expired days.
 */
export function appendDay(dir: string, at: string, suffix: string, line: string): void {
  if (!ownDir(dir)) return;
  const fd = openSync(join(dir, `${dayStem(at)}${suffix}`), APPEND, 0o600);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.uid !== process.getuid?.() || info.size >= DAY_LIMIT) return;
    writeSync(fd, line);
    if (info.size === 0) prune(dir, at);
  } finally {
    closeSync(fd);
  }
}

/**
 * How the call ended: the exit code answered (by Python on a compared call, with the engine's own
 * `ms` and the verdict), or why the call was left to Python.
 */
export type Outcome =
  | { exit: number; ms?: number; shadow?: Verdict | "failed" | undefined }
  | { defer: string; errClass?: string | undefined; errCode?: string | undefined };

interface Row {
  v: 1;
  at: string;
  command: string;
  sub: string | undefined;
  flags: string[];
  stage: 1 | null;
  exit: number | undefined;
  defer: string | undefined;
  /** Constructor name of a thrown error on `handler failed` (`NonError` otherwise). */
  err_class?: string | undefined;
  /** Safe errno-style `error.code` on `handler failed`, when present. */
  err_code?: string | undefined;
  ms: number;
  shadow: Verdict | "failed" | undefined;
  /** Time waiting for the reviews lock, part of `ms`; absent when 0. */
  lock_wait_ms?: number | undefined;
  /** Tries of the write, when more than one. */
  attempts?: number | undefined;
  /** Installed `SKILL.md` version that handled the call; absent when unavailable or on old rows. */
  skill_version?: string | undefined;
}

function errorFields(
  outcome: Outcome,
  defer: string | undefined,
): Pick<Row, "err_class" | "err_code"> {
  if (defer !== "handler failed" || !("defer" in outcome)) return {};
  return { err_class: outcome.errClass, err_code: outcome.errCode };
}

export function recordCall(
  env: Env,
  argv: readonly string[],
  started: number,
  outcome: Outcome,
  meter?: LockMeter,
): void {
  if (env.AO_ENGINE_RECORD === "0") return;
  try {
    const dir = recordDir(env);
    if (dir === undefined) return;
    const [command = "", ...args] = argv;
    const waited = Math.round(meter?.waitMs ?? 0);
    const attempts = meter?.attempts ?? 0;
    const defer = "defer" in outcome ? recordedDeferReason(outcome.defer) : undefined;
    const row: Row = {
      v: 1,
      at: new Date().toISOString(),
      command,
      sub: subcommandOf(command, args),
      flags: flagsOf(args),
      stage: approved(argv) ? 1 : null,
      exit: "exit" in outcome ? outcome.exit : undefined,
      defer,
      ...errorFields(outcome, defer),
      ms: Math.max(0, ("ms" in outcome ? outcome.ms : undefined) ?? Date.now() - started),
      shadow: "shadow" in outcome ? outcome.shadow : undefined,
      lock_wait_ms: waited > 0 ? waited : undefined,
      attempts: attempts > 1 ? attempts : undefined,
      skill_version: skillVersion(),
    };
    const line = JSON.stringify(row) + "\n";
    if (Buffer.byteLength(line) <= LINE_LIMIT) appendDay(dir, row.at, ".jsonl", line);
  } catch {
    // Fail open: the record is never worth a changed answer.
  }
}

const isText = (value: unknown): boolean => typeof value === "string";

/** The row of one line, or `undefined` for a torn or invalid one. Added fields are kept. */
function parseRow(line: string): Row | undefined {
  try {
    const row = JSON.parse(line) as Partial<Row> | null;
    const whole =
      row?.v === 1 &&
      isText(row.at) &&
      isText(row.command) &&
      Array.isArray(row.flags) &&
      typeof row.ms === "number";
    return whole ? (row as Row) : undefined;
  } catch {
    return undefined;
  }
}

/** The text of a day file, empty when it was deleted after it was listed. */
function dayText(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return "";
    throw error;
  }
}

/**
 * The rows of one file of record lines, and how many lines were torn or invalid.
 *
 * @public
 */
export function readRows(path: string): { records: Row[]; skipped: number } {
  const records: Row[] = [];
  let skipped = 0;
  const lines = dayText(path).split("\n");
  // What follows the last newline was not fully written, whether or not it parses.
  if (lines.pop() !== "") skipped++;
  for (const line of lines) {
    if (line === "") continue;
    const row = parseRow(line);
    if (row === undefined) skipped++;
    else records.push(row);
  }
  return { records, skipped };
}

/**
 * Every recorded row, oldest day first, and how many lines were torn or invalid.
 *
 * @public
 */
export function readRecords(env: Env): { records: Row[]; skipped: number } {
  const records: Row[] = [];
  let skipped = 0;
  const dir = recordDir(env);
  if (dir === undefined || lstatSync(dir, { throwIfNoEntry: false }) === undefined)
    return { records, skipped };
  for (const name of readdirSync(dir)
    .filter((entry) => DAY_FILE.test(entry))
    .toSorted()) {
    const day = readRows(join(dir, name));
    records.push(...day.records);
    skipped += day.skipped;
  }
  return { records, skipped };
}
