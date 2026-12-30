import { dirname, join, resolve } from "node:path";

import { backlogMicros } from "../../backlog/timestamp.ts";
import {
  deferNow,
  guarded,
  handled,
  refuseLedger,
  type RetroCommandResult,
  type RetroEnv,
} from "../../commands-retro/types.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { gateStats, reportGateFriction } from "../ledger/gate-stats.ts";
import {
  requireRetroEnv,
  resolveAssets,
  requirePlainAssets,
  requirePlainPolicy,
} from "./deferred-guards.ts";
import { active, snapshot } from "./dispatch-decide.ts";
import { get, retroWindow, reportRows, type Row } from "./ledger.ts";
import { reportInputs, reportTime } from "./report-inputs.ts";

const DISPATCH_EVENTS = new Set(["dispatch", "dispatch-exempt", "dispatch-hold"]);
const DAY_MS = 86_400_000;

const RETRO_START_TIMEOUT_MS = 6 * 3_600_000;
const DIGIT = pythonRegex(String.raw`^[0-9]`);

function exemptDispatchCount(rows: readonly Row[], repo: string, now: number): number {
  const events = rows.filter(
    (row) =>
      get(row, "repo") === repo &&
      typeof get(row, "event") === "string" &&
      (row.event === "filing" || DISPATCH_EVENTS.has(String(row.event))) &&
      typeof get(row, "ref") === "string",
  );
  const latest = snapshot(events, now);
  const exempt = new Set<string>();
  for (const row of events) {
    const stamp = backlogMicros(row.ts);
    if (
      row.event === "dispatch-exempt" &&
      !Object.hasOwn(row, "reservation_state") &&
      stamp !== null &&
      stamp <= now * 1000 &&
      now * 1000 - stamp < DAY_MS * 1000
    ) {
      exempt.add(String(row.ref));
    }
  }
  latest.forEach((row) => {
    if (
      row.event === "dispatch-exempt" &&
      row.reservation_state === "confirmed" &&
      active(row, now)
    ) {
      exempt.add(String(row.ref));
    }
  });
  return exempt.size;
}

function runLiveReport(argv: readonly string[], env: RetroEnv): RetroCommandResult {
  const { repo, rawNow } = reportInputs(argv);
  requireRetroEnv(env.env);
  const assetsPath = resolveAssets(env);
  requirePlainAssets(assetsPath, repo);
  requirePlainPolicy(resolve(env.cwd), env.env);
  const rows = reportRows(join(dirname(assetsPath), "ledger.jsonl"), [
    "retro",
    "gate",
    ...DISPATCH_EVENTS,
    "filing",
  ]);
  const { open: marker, since } = retroWindow(rows, repo);
  if (marker === undefined) deferNow("no open retro");
  const stamp = get(marker, "ts");
  if (typeof stamp !== "string" || !DIGIT.test(stamp))
    refuseLedger("invalid retro start timestamp");
  const { now, display, elapsedMicros } = reportTime(stamp, rawNow);
  if (elapsedMicros >= RETRO_START_TIMEOUT_MS * 1000) deferNow("retro start is not live");
  const exempt = exemptDispatchCount(rows, repo, now);
  const lines: string[] = [];
  const stats = gateStats(rows, {
    repo,
    since: backlogMicros(since),
    ref: "",
    routes: new Map(),
  });
  reportGateFriction(stats, { gate_manual_clear_ratio: 0.3, gate_min_resolved: 3 }, (line) =>
    lines.push(line),
  );
  if (exempt > 0) lines.push(`exempt dispatches: ${exempt} in the last 24 h`);
  lines.push(`action: retro already running (started ${display})`);
  return handled(0, lines);
}

export function runDeferredRetroCheck(argv: readonly string[], env: RetroEnv): RetroCommandResult {
  return guarded(() => runLiveReport(argv, env));
}
