import type { PendingReducedWrite } from "../../host/ledger-cache.ts";
import type { AssetsView } from "../../host/types.ts";
import { pythonRegex } from "../../parity/regex.ts";
import type { Observation, SelectedBlock } from "../../supervision/entry.ts";
import { flagStamp, localStamp } from "../ledger/clock.ts";
import { deferNow, handled, type SelectionResult } from "../selection/types.ts";
import { lexical, pathFlag, type Parsed } from "./args.ts";
import type { ChildCheck } from "./child-health.ts";
import { dump, isMap, own } from "./listing.ts";
import { readJson } from "./read.ts";

export const STATE = ".conversations.tick.json";
const STEERING = pythonRegex(String.raw`^(?:AO_|ORCH_|GIT_|AGENT_ORCHESTRATION_(?!ASSETS\Z))`);
const DAY = pythonRegex(String.raw`^[0-9]{4}-[0-9]{2}-[0-9]{2}\Z`);
const INDEX_KEY = pythonRegex(String.raw`^(?:0|[1-9][0-9]*)\Z`);
const NON_ASCII = pythonRegex(String.raw`[^\x00-\x7f]`);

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
  children: ChildCheck;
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
  AO_ENGINE: (value) => ["", "python", "hybrid", "ts"].includes(value),
  AO_ENGINE_DIR: absolute,
  AO_PYTHON_CLI: absolute,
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

/** `_read_nudge_days` and the rewrite of `_claim_conversations`: today's claims and the alerts. */
export function nextState(
  path: string,
  when: Time,
): { text: string; stalled: boolean; selected: readonly SelectedBlock[] } {
  const state = readJson(path, '{"days": {}}');
  const days = isMap(state) ? own(state, "days") : undefined;
  if (!isMap(days)) throw new Error("invalid days");
  const entries = Object.entries(days);
  if (
    entries.some(([key, day]) => INDEX_KEY.test(key) || typeof day !== "string" || !DAY.test(day))
  )
    throw new Error("invalid or reordered days");
  if (when.claim === undefined) throw new Error("no evaluation");
  const next = when.claim(days as Days);
  // Python's `_board_conversations` rejects classifications outside `_CONVERSATION_ALERTS`, so
  // persist #498 `self-assigned` alerts under Python's `finished-unreported`.
  const persisted: Observation[] = next.alerts.map((alert) =>
    alert.classification === "self-assigned"
      ? { ...alert, classification: "finished-unreported" }
      : alert,
  );
  const text = `{"days": ${dump(next.days)}, "observed_at": ${JSON.stringify(when.stamp)}, "alerts": ${dump(persisted)}}\n`;
  // JSON.stringify escapes a lone surrogate, which Python cannot write: look at the raw keys too.
  if (Object.keys(next.days).some((key) => NON_ASCII.test(key))) throw new Error("non-ASCII key");
  if (NON_ASCII.test(text)) throw new Error("non-ASCII state");
  return { text, stalled: next.stalled, selected: next.selected };
}
