import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";

import type { PendingReducedWrite } from "../../host/ledger-cache.ts";
import type { AssetsView } from "../../host/types.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { SKILL_DIR_ENV } from "../../skill-dir.ts";

export { SKILL_DIR_ENV };
import type { Observation, SelectedBlock } from "../../supervision/entry.ts";
import { flagStamp, localStamp } from "../ledger/clock.ts";
import { deferNow, handled, type SelectionResult } from "../selection/types.ts";
import { lexical, pathFlag, type Parsed } from "./args.ts";
import { dump, isMap, own } from "./listing.ts";

export const STATE = ".conversations.tick.json";
const READ_MAX = 1024 * 1024;
const MAX_DEPTH = 100;
const MAX_INT_DIGITS = 4300;
const NUMBER_CHARS = "0123456789+-.eE";
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const STEERING = pythonRegex(String.raw`^(?:AO_|ORCH_|GIT_|AGENT_ORCHESTRATION_(?!ASSETS\Z))`);
const DAY = pythonRegex(String.raw`^[0-9]{4}-[0-9]{2}-[0-9]{2}\Z`);
const INDEX_KEY = pythonRegex(String.raw`^(?:0|[1-9][0-9]*)\Z`);

/** Corrupt or unreadable conversation claim state (Python exits 1 with `RESTORE`). */
export class StateError extends Error {}

export const RESTORE = "restore access to valid plan and conversation tick state";
export const failed = (decision: string): SelectionResult =>
  handled(1, ["error: 1 problem(s); action: " + decision]);

type Days = Record<string, string>;
/** The tick's evaluation against the already claimed days: the next days and every alert. */
type Claim = (claimed: Days) => {
  days: Days;
  alerts: readonly Observation[];
  /** A stalled alert not claimed today: claiming it appends a quality row. */
  stalled: boolean;
  /** `_batch_tick`'s `active`: the snapshot's threads still at work. */
  active: ReadonlySet<string>;
  /** Selected blocks from `_claim_conversations`, for quality-claim telemetry. */
  selected: readonly SelectedBlock[];
};
/** What `tickHost` read of the host for the batch tick. */
export type TickHost = {
  assets: AssetsView | undefined;
  children: import("./child-health.ts").ChildCheck;
  /** The assets folder: the ledger, the local catalog and the worktree summaries. */
  dir: string;
  /** `_quality_claim_ledger`: a claimed stalled block appends quality rows. */
  quality: boolean;
  /** `_flag_unapproved_fast` (default true). */
  flagFast: boolean;
  pendingCache?: PendingReducedWrite[];
};

export type Time = { stamp: string; day: string; claim?: Claim };

/** What a caller's environment and path forms may carry for the oracle's own reading to match. */
export function checkCaller(vars: NodeJS.ProcessEnv, parsed: Parsed): void {
  if (Object.keys(vars).some((name) => STEERING.test(name))) deferNow("steering variable");
  if (lexical.test(pathFlag(parsed, "--plans-dir") ?? "")) deferNow("path form needs Python");
}

const absolute = (value: string): boolean => value.startsWith("/");
/** What `bin/orch` and its launcher export, with the values that leave `board_cmd` unchanged. */
const LAUNCHER: Readonly<Record<string, (value: string) => boolean>> = {
  AO_ALLOW_PYTHON: (value) => value === "" || value === "0" || value === "1",
  AO_ENGINE: (value) => ["", "python", "hybrid", "ts"].includes(value),
  AO_ENGINE_DIR: absolute,
  AO_PYTHON_CLI: absolute,
  [SKILL_DIR_ENV]: absolute,
  // It only locates the health record, and Python runs no command that opens an editor.
  AO_BIN_CACHE_DIR: () => true,
  GIT_EDITOR: () => true,
  // Native binary build stamps; Python's board and snapshot read neither.
  AO_BUILD_ENGINE_VERSION: () => true,
  AO_BUILD_SOURCE_TREE: () => true,
};

/** `checkCaller` for `board`, without the variables that steer nothing there. */
export function checkBoardCaller(vars: NodeJS.ProcessEnv, parsed: Parsed): void {
  const steering = Object.entries(vars).filter(
    ([name, value]) => !(Object.hasOwn(LAUNCHER, name) && LAUNCHER[name]?.(value ?? "") === true),
  );
  checkCaller(Object.fromEntries(steering), parsed);
}

/** `get_now(--now)` and its claim day in UTC (the default `nudge_timezone`). The wall clock needs the caller's zone. */
export function clock(parsed: Parsed, vars: NodeJS.ProcessEnv): Time {
  const given = parsed.flags.get("--now");
  if (typeof given === "string") {
    const stamp = flagStamp(given);
    return { stamp, day: new Date(stamp).toISOString().slice(0, 10) };
  }
  if (vars.TZ !== process.env.TZ) deferNow("the time zone needs Python");
  const at = new Date();
  const local = localStamp(at);
  const micros = at.getMilliseconds() * 1000;
  const fraction = micros === 0 ? "" : "." + String(micros).padStart(6, "0");
  return {
    stamp: local.slice(0, 19) + fraction + local.slice(19),
    day: at.toISOString().slice(0, 10),
  };
}

function scanNumberEnd(text: string, start: number): number {
  let end = start + 1;
  while (end < text.length && NUMBER_CHARS.includes(text.charAt(end))) end++;
  const token = text.slice(start, end);
  const digits = token.length - (token.startsWith("-") ? 1 : 0);
  if (
    !token.includes(".") &&
    !token.includes("e") &&
    !token.includes("E") &&
    digits > MAX_INT_DIGITS
  )
    deferNow("conversation state needs Python");
  return end - 1;
}

/** Defer on JSON Python may reject (int > 4300 digits, depth > 100); floats stay native. */
function checkClaimJson(text: string): void {
  let depth = 0;
  for (let at = 0, quoted = false; at < text.length; at++) {
    const ch = text.charAt(at);
    if (quoted) {
      if (ch === "\\") at++;
      else if (ch === '"') quoted = false;
    } else if (ch === '"') quoted = true;
    else if (ch === "[" || ch === "{") {
      if (++depth > MAX_DEPTH) deferNow("conversation state needs Python");
    } else if (ch === "]" || ch === "}") depth--;
    else if (ch === "-" || (ch >= "0" && ch <= "9")) at = scanNumberEnd(text, at);
  }
}

/** True when `text` is valid Python JSON whose only JS syntax failure is NaN / ±Infinity. */
function hasPythonConstant(text: string): boolean {
  let out = "";
  let replaced = false;
  for (let at = 0, quoted = false; at < text.length; at++) {
    const ch = text.charAt(at);
    if (quoted) {
      out += ch;
      if (ch === "\\" && at + 1 < text.length) out += text.charAt(++at);
      else if (ch === '"') quoted = false;
    } else if (ch === '"') {
      quoted = true;
      out += ch;
    } else if (text.startsWith("-Infinity", at)) {
      out += "0";
      at += 8;
      replaced = true;
    } else if (text.startsWith("Infinity", at)) {
      out += "0";
      at += 7;
      replaced = true;
    } else if (text.startsWith("NaN", at)) {
      out += "0";
      at += 2;
      replaced = true;
    } else {
      out += ch;
    }
  }
  if (!replaced) return false;
  try {
    JSON.parse(out);
    return true;
  } catch {
    return false;
  }
}

function readClaimState(path: string): unknown {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { days: {} };
    if (code === "ELOOP") deferNow("conversation state needs Python");
    throw new StateError("unreadable state");
  }
  let bytes: Buffer;
  try {
    const stat = fstatSync(fd);
    if (stat.isDirectory()) throw new StateError("state is a directory");
    if (!stat.isFile()) deferNow("conversation state needs Python");
    const buffer = Buffer.alloc(READ_MAX + 1);
    let size = 0;
    for (let got = 1; got > 0 && size < buffer.length; size += got) {
      try {
        got = readSync(fd, buffer, size, buffer.length - size, size);
      } catch {
        throw new StateError("unreadable state");
      }
    }
    if (size > READ_MAX) deferNow("conversation state needs Python");
    bytes = Buffer.from(buffer.subarray(0, size));
  } finally {
    closeSync(fd);
  }
  let text: string;
  try {
    text = utf8.decode(bytes);
  } catch {
    throw new StateError("invalid state UTF-8");
  }
  try {
    const parsed = JSON.parse(text) as unknown;
    checkClaimJson(text);
    return parsed;
  } catch (error) {
    if (error instanceof SyntaxError) {
      if (hasPythonConstant(text)) deferNow("conversation state needs Python");
      throw new StateError("invalid state JSON");
    }
    if (error instanceof RangeError) deferNow("conversation state needs Python");
    throw error;
  }
}

/** `_read_nudge_days` and the rewrite of `_claim_conversations`: today's claims and the alerts. */
export function nextState(
  path: string,
  when: Time,
): { text: string; stalled: boolean; selected: readonly SelectedBlock[] } {
  const state = readClaimState(path);
  const days = isMap(state) ? own(state, "days") : undefined;
  if (!isMap(days)) throw new StateError("invalid days");
  const entries = Object.entries(days);
  if (entries.some(([, day]) => typeof day !== "string" || !DAY.test(day)))
    throw new StateError("invalid days");
  if (entries.some(([key]) => INDEX_KEY.test(key) || !key.isWellFormed()))
    deferNow("conversation state needs Python");
  if (when.claim === undefined) throw new StateError("no evaluation");
  const next = when.claim(days as Days);
  // Python's `_board_conversations` rejects classifications outside `_CONVERSATION_ALERTS`, so
  // persist #498 `self-assigned` alerts under Python's `finished-unreported`.
  const persisted: Observation[] = next.alerts.map((alert) =>
    alert.classification === "self-assigned"
      ? { ...alert, classification: "finished-unreported" }
      : alert,
  );
  // JSON.stringify escapes a lone surrogate, which Python cannot write: look at the raw keys too.
  if (Object.keys(next.days).some((key) => !key.isWellFormed()))
    deferNow("conversation state needs Python");
  const text = `{"days": ${dump(next.days)}, "observed_at": ${JSON.stringify(when.stamp)}, "alerts": ${dump(persisted)}}\n`;
  if (!text.isWellFormed()) deferNow("conversation state needs Python");
  return { text, stalled: next.stalled, selected: next.selected };
}
