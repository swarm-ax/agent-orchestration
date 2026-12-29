// Daily board nudges (`orch_board.py`: `_nudge_day`, `_nudge_candidates`, `_read_board_state`,
// `_board_nudges`, and `board-nudge` quality-claim rows). Isolated module ready to wire into
// `board.ts` / `board-view.ts` once Lane 4's board PRs land.
import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";

import { pythonRegex } from "../../parity/regex.ts";
import { CAP, more, parseInstant, pyDumps, shellQuote, shown } from "../../supervision/text.ts";
import { pyIsPrintable, pyNonblank } from "../landing/forge/forge-text.ts";
import { deferNow } from "../selection/types.ts";
import { isMap, own, type Json } from "./listing.ts";
import * as lock from "./owner-lock.ts";
import { parseJson, readState } from "./read.ts";

export const NUDGE_STATE = ".board-nudges.json";
/** @public Used by nudge.process.test.ts. */
export const BOARD_NUDGE_NOTE = "board nudge state unreadable; repair it before claiming nudges";
/** @public Used by nudge.process.test.ts. */
export const BOARD_NUDGE_ERROR = "restore access to valid board nudge state";

const DAY = pythonRegex(String.raw`^[0-9]{4}-[0-9]{2}-[0-9]{2}\Z`);
const MISSING_STATE = '{"days": {}}';
const RESERVED_SUBCOMMANDS = new Set(["sync", "handoff", "ready", "lifecycle"]);

type NudgeReason = "lag" | "stale";
export type NudgePlan = {
  name: string;
  stale: boolean;
  lagCount: number;
  owningThread: string | null;
};
export type NudgeCandidate = {
  name: string;
  key: string;
  thread: string;
  reason: NudgeReason;
  action: string;
};
export type NudgeCommandContext = {
  cwd: string;
  pdir: string;
  assetsPath?: string | undefined;
  defaultAssetsPath?: string | undefined;
  repo?: string | undefined;
  plansDir?: string | undefined;
  harness?: string | undefined;
};
/** @public Used by nudge.process.test.ts. */
export type NudgeClaimRow = {
  event: "board-nudge";
  ts: string;
  thread_key: string;
  claim: string;
  reason: NudgeReason;
};
export type NudgeQualityLedger = {
  namespace?: string;
  append: (rows: readonly NudgeClaimRow[]) => string | undefined;
};
export type NudgeResult =
  | { kind: "ok"; nudges: readonly NudgeCandidate[]; extra: number; note: string | undefined }
  | { kind: "error"; action: string };
type BoardStateRead =
  | { kind: "ok"; state: Json; days: Record<string, string> }
  | { kind: "invalid"; message: string };

const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
const shlexJoin = (args: readonly string[]): string => args.map(shellQuote).join(" ");

function realpathOrDefer(path: string, reason: string): string {
  try {
    return realpathSync(path);
  } catch {
    return deferNow(reason);
  }
}

function utcIso(nowIso: string): string {
  if (nowIso.trimStart().startsWith("0000")) deferNow("nudge timestamp needs Python");
  const instant = parseInstant(nowIso);
  if (instant === undefined || !instant.offset) deferNow("nudge timestamp needs Python");
  const iso = new Date(Math.floor(instant.micros / 1000)).toISOString();
  if (iso.length !== 24 || iso.startsWith("0000-")) deferNow("nudge timestamp needs Python");
  return iso.slice(0, 19) + "+00:00";
}

/** `_nudge_day`: UTC calendar date of `nowIso`; non-UTC timezones and year 0000 defer. */
export function nudgeDay(nowIso: string, timezone = "UTC"): string {
  if (timezone !== "UTC") deferNow("board.nudge_timezone needs Python");
  return utcIso(nowIso).slice(0, 10);
}

/** `_item_action_path`: relative path from `cwd` matching Python's `os.path.relpath`. */
function itemActionPath(value: string, cwd: string): string {
  if (value.startsWith("~")) deferNow("home path needs Python");
  const rel = relative(cwd, resolve(cwd, value));
  return rel === "" ? "." : rel;
}

function orchCommand(
  command: string,
  args: readonly string[],
  ctx: NudgeCommandContext,
  preserve: readonly ("assets" | "repo" | "plans_dir")[],
): string {
  const parts: string[] = [];
  if (ctx.harness !== undefined && ctx.harness !== "") parts.push("--harness", ctx.harness);
  parts.push(command, ...args);
  for (const name of preserve) {
    const value = name === "assets" ? ctx.assetsPath : name === "repo" ? ctx.repo : ctx.plansDir;
    if (value !== undefined) parts.push("--" + name.replaceAll("_", "-"), value);
  }
  return shlexJoin(["orch.py", ...parts]);
}

function itemSyncCommand(planPath: string, ctx: NudgeCommandContext): string {
  const [base, out] = [basename(planPath), [] as string[]];
  if (ctx.assetsPath !== undefined) {
    if (ctx.defaultAssetsPath === undefined) deferNow("assets path needs Python");
    const actual = realpathOrDefer(ctx.assetsPath, "assets path needs Python");
    const fallback = realpathOrDefer(ctx.defaultAssetsPath, "assets path needs Python");
    if (actual !== fallback) out.push("--assets", itemActionPath(ctx.assetsPath, ctx.cwd));
  }
  if (ctx.repo !== undefined) out.push("--repo", itemActionPath(ctx.repo, ctx.cwd));
  if (ctx.plansDir !== undefined) out.push("--plans-dir", itemActionPath(ctx.plansDir, ctx.cwd));
  const slug = base.endsWith(".md") ? base.slice(0, -3) : base;
  const realPlan = realpathOrDefer(planPath, "plan path needs Python");
  const cwdCollision = join(ctx.cwd, slug);
  const defaultPath = existsSync(cwdCollision) ? cwdCollision : join(ctx.pdir, slug + ".md");
  const realDefault = realpathOrDefer(defaultPath, "plan path needs Python");
  const usePath =
    RESERVED_SUBCOMMANDS.has(slug) || slug.startsWith("-") || realDefault !== realPlan;
  const rel = usePath ? itemActionPath(planPath, ctx.cwd) : slug;
  const target = usePath && (basename(rel) === rel || rel.startsWith("-")) ? "./" + rel : rel;
  return shlexJoin(["orch.py", "item", "sync", target, ...out]);
}

/** `_plan_refresh_action`: the exact `run ...` or `record the current state...` clause. */
function planRefreshAction(
  planPath: string,
  reason: NudgeReason,
  ctx: NudgeCommandContext,
): string {
  if (reason === "lag") return "run " + itemSyncCommand(planPath, ctx);
  const command = orchCommand("item", [planPath, "<item-id>", "--state", "<current-state>"], ctx, [
    "assets",
    "repo",
  ]);
  return "record the current state: fill <item-id> and <current-state>, then run " + command;
}

/** `_nudge_candidates`: ordered nudge entries for stale or lagging owned plans. */
export function nudgeCandidates(
  plans: readonly NudgePlan[],
  day: string,
  ctx: NudgeCommandContext,
): NudgeCandidate[] {
  const out: NudgeCandidate[] = [];
  for (const plan of plans) {
    if (
      (!plan.stale && plan.lagCount <= 0) ||
      plan.owningThread === null ||
      plan.owningThread === ""
    )
      continue;
    const reason: NudgeReason = plan.lagCount > 0 ? "lag" : "stale";
    const reasonText = plan.lagCount > 0 ? `${plan.lagCount} lagging item(s)` : "stale plan";
    const key = `plan-${sha256(plan.name).slice(0, 12)}-${day}`;
    const nextStep = planRefreshAction(join(ctx.pdir, plan.name + ".md"), reason, ctx);
    out.push({
      name: plan.name,
      key,
      thread: plan.owningThread,
      reason,
      action: `action: nudge ${shown(plan.owningThread, 90)} for ${shown(plan.name, 70)} (${reasonText}); ${nextStep}`,
    });
  }
  return out;
}

function validateBoardState(loaded: unknown, path: string): BoardStateRead {
  if (!isMap(loaded)) return { kind: "invalid", message: `repair invalid days value in ${path}` };
  const days = own(loaded, "days");
  if (!isMap(days)) return { kind: "invalid", message: `repair invalid days value in ${path}` };
  const out = Object.create(null) as Record<string, string>;
  for (const [key, value] of Object.entries(days)) {
    if (typeof value !== "string" || !DAY.test(value))
      return { kind: "invalid", message: `repair invalid days value in ${path}` };
    out[key] = value;
  }
  return { kind: "ok", state: loaded, days: out };
}

function parseBoardStateText(text: string, path: string): BoardStateRead {
  const err = { bad: false };
  const loaded = parseJson(text, () => {
    err.bad = true;
    return undefined;
  });
  return err.bad
    ? { kind: "invalid", message: `repair invalid JSON in ${path}` }
    : validateBoardState(loaded, path);
}

/**
 * `_read_board_state`: loads and validates `.board-nudges.json`. Missing file gives `{ days: {} }`.
 * @public Used by nudge.process.test.ts.
 */
export function readBoardNudgeState(path: string): { state: Json; days: Record<string, string> } {
  const parsed = parseBoardStateText(readState(path, MISSING_STATE).text, path);
  if (parsed.kind === "invalid") throw new Error(parsed.message);
  return { state: parsed.state, days: parsed.days };
}

function unclaimed(
  candidates: readonly NudgeCandidate[],
  days: Record<string, string>,
  day: string,
  lineLimit: number | undefined,
): { emitted: NudgeCandidate[]; extra: number } {
  const available = candidates.filter((c) => own(days, c.name) !== day);
  const emitted = lineLimit === undefined ? available : available.slice(0, lineLimit);
  return { emitted, extra: available.length - emitted.length };
}

/**
 * `_quality_claim_rows` for `event = "board-nudge"`.
 * @public Used by nudge.process.test.ts.
 */
export function buildBoardNudgeClaimRows(
  statePath: string,
  emitted: readonly NudgeCandidate[],
  nowIso: string,
  day: string,
  namespaceOverride?: string,
): NudgeClaimRow[] {
  const namespace =
    namespaceOverride ??
    join(realpathOrDefer(dirname(statePath), "nudge state path needs Python"), basename(statePath));
  const ts = utcIso(nowIso);
  const seen = new Set<string>();
  const rows: NudgeClaimRow[] = [];
  for (const candidate of emitted) {
    if (!pyNonblank(candidate.thread) || !pyIsPrintable(candidate.thread)) continue;
    const identity = sha256(candidate.thread);
    const claim = sha256(pyDumps([namespace, "board-nudge", identity, candidate.name, day]));
    if (seen.has(claim)) continue;
    seen.add(claim);
    rows.push({ event: "board-nudge", ts, thread_key: identity, claim, reason: candidate.reason });
  }
  return rows;
}

function readNudgesReadOnly(
  candidates: readonly NudgeCandidate[],
  day: string,
  path: string,
  lineLimit: number | undefined,
): NudgeResult {
  const parsed = parseBoardStateText(readState(path, MISSING_STATE).text, path);
  if (parsed.kind === "invalid") {
    const { emitted, extra } = unclaimed(candidates, {}, day, lineLimit);
    return { kind: "ok", nudges: emitted, extra, note: BOARD_NUDGE_NOTE };
  }
  const { emitted, extra } = unclaimed(candidates, parsed.days, day, lineLimit);
  return { kind: "ok", nudges: emitted, extra, note: undefined };
}

function claimBoardNudges(
  candidates: readonly NudgeCandidate[],
  day: string,
  path: string,
  lineLimit: number | undefined,
  nowIso: string | undefined,
  qualityLedger: NudgeQualityLedger | undefined,
): NudgeResult {
  lock.checkLockFile(path + lock.LOCK_SUFFIX);
  const raw = readState(path, MISSING_STATE);
  const initial = parseBoardStateText(raw.text, path);
  if (initial.kind === "invalid") {
    lock.touchLock(path + lock.LOCK_SUFFIX);
    return { kind: "error", action: BOARD_NUDGE_ERROR };
  }
  const wantQuality = qualityLedger !== undefined && nowIso !== undefined;
  const namespace = wantQuality
    ? (qualityLedger.namespace ??
      join(realpathOrDefer(dirname(path), "nudge state path needs Python"), basename(path)))
    : undefined;
  const out = {
    emitted: [] as NudgeCandidate[],
    extra: 0,
    invalid: false,
    note: undefined as string | undefined,
    rows: [] as NudgeClaimRow[],
  };
  const err = lock.casCommit(
    path,
    MISSING_STATE,
    raw,
    initial.state,
    (cur) => {
      const validated = validateBoardState(cur, path);
      if (validated.kind === "invalid") return ((out.invalid = true), undefined);
      const next = unclaimed(candidates, validated.days, day, lineLimit);
      out.emitted = next.emitted;
      out.extra = next.extra;
      out.rows = [];
      if (out.emitted.length === 0) return undefined;
      const nextDays = Object.create(null) as Json;
      for (const [k, v] of Object.entries(validated.days)) nextDays[k] = v;
      for (const candidate of out.emitted) nextDays[candidate.name] = day;
      const body = lock.pyJson({ ...validated.state, days: nextDays }) + "\n";
      if (wantQuality && namespace !== undefined)
        out.rows = buildBoardNudgeClaimRows(path, out.emitted, nowIso, day, namespace);
      return body;
    },
    BOARD_NUDGE_ERROR,
  );
  if (out.invalid) return { kind: "error", action: BOARD_NUDGE_ERROR };
  if (err !== undefined) return { kind: "error", action: err };
  if (wantQuality && out.rows.length > 0) {
    const nextNote = qualityLedger.append(out.rows);
    if (nextNote !== undefined) out.note = nextNote;
  }
  return { kind: "ok", nudges: out.emitted, extra: out.extra, note: out.note };
}

/** Read/validate `.board-nudges.json` (and lock file when claiming) before writing any earlier cache. */
export function preflightBoardNudgeState(pdir: string, claim: boolean): void {
  const path = join(pdir, NUDGE_STATE);
  if (claim) lock.checkLockFile(path + lock.LOCK_SUFFIX);
  parseJson(readState(path, MISSING_STATE).text, () => undefined);
}

/** `_board_nudges`: filter unclaimed nudges; when `claim` is true, persist atomically under SQLite lock. */
export function boardNudges(
  candidates: readonly NudgeCandidate[],
  day: string,
  pdir: string,
  claim: boolean,
  lineLimit: number | undefined,
  nowIso?: string,
  qualityLedger?: NudgeQualityLedger,
): NudgeResult {
  if (candidates.length === 0) return { kind: "ok", nudges: [], extra: 0, note: undefined };
  const path = join(pdir, NUDGE_STATE);
  return claim
    ? claimBoardNudges(candidates, day, path, lineLimit, nowIso, qualityLedger)
    : readNudgesReadOnly(candidates, day, path, lineLimit);
}

/** Decision clause from `orch_board.py:641-644`. */
export function nudgeDecisionPart(
  claim: boolean,
  hasNudges: boolean,
  note: string | undefined,
  claimCommand: string,
): string | undefined {
  if (!hasNudges || note === BOARD_NUDGE_NOTE) return undefined;
  return claim ? "send the listed daily nudges" : "claim nudges with " + claimCommand;
}

/** Display lines from `orch_board_display.py:118-121`. */
export function formatNudgeLines(
  nudges: readonly NudgeCandidate[],
  extra: number,
  full: boolean,
): string[] {
  const lines = nudges.map((n) => "  " + n.action);
  const shownLines =
    full || lines.length <= CAP ? lines : [...lines.slice(0, CAP), more(lines.length - CAP)];
  if (extra > 0) shownLines.push(more(extra));
  return shownLines;
}
