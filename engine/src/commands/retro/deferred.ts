import { lstatSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { backlogMicros } from "../../backlog/timestamp.ts";
import {
  deferNow,
  guarded,
  handled,
  type RetroCommandResult,
  type RetroEnv,
} from "../../commands-retro/types.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { gateStats, reportGateFriction } from "../ledger/gate-stats.ts";
import { hasSteeringEnv, requirePlainAssets, requirePlainPolicy } from "./deferred-guards.ts";
import { active, snapshot } from "./dispatch-decide.ts";
import { get, retroWindow, parseRows, readLedger, type Row } from "./ledger.ts";
import { reportInputs, reportTime } from "./report-inputs.ts";

export const PLAIN_REPO = pythonRegex(String.raw`^[A-Za-z0-9][A-Za-z0-9._-]{0,79}\Z`);

const DISPATCH_EVENTS = new Set(["dispatch", "dispatch-exempt", "dispatch-hold"]);
const UNSAFE_REF = pythonRegex(String.raw`[^A-Za-z0-9._#:-]+`);
const EDGE_DASH = pythonRegex(String.raw`^-+|-+\Z`);

const DAY_MS = 86_400_000;

const RETRO_START_TIMEOUT_MS = 6 * 3_600_000;
const DIGIT = pythonRegex(String.raw`^[0-9]`);

function requireNoSteering(env: RetroEnv): void {
  if (hasSteeringEnv(env.env)) deferNow("steering variable");
}

export function cleanRef(ref: string): string {
  const joined = ref.split(UNSAFE_REF).join("-");
  return joined.split(EDGE_DASH).join("").slice(0, 64) || "item";
}

export function resolveAssets(env: RetroEnv): string {
  if (env.assetsPath === "" || env.assetsPath.startsWith("~"))
    deferNow("assets path needs expansion");
  return resolve(env.cwd, env.assetsPath);
}

export function requireCleanArchives(
  dir: string,
  blocked: ReadonlySet<string>,
  gates?: Row[],
): string[] {
  if (lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() !== true) return [];
  const archives: string[] = [];
  for (const name of readdirSync(dir).sort()) {
    if (
      name.startsWith("ledger.jsonl.rollup") ||
      name.startsWith("ledger.jsonl.usage.jsonl") ||
      name === "ledger.jsonl.order"
    )
      deferNow("ledger has rollup, usage, or order segment");
    if (!name.startsWith("ledger.jsonl.archive-")) continue;
    archives.push(name);
    const text = readLedger(join(dir, name));
    if (text === undefined) continue;
    for (const row of parseRows(text)) {
      const event = get(row, "event");
      if (event === "gate") gates?.push(row);
      if (typeof event === "string" && blocked.has(event))
        deferNow("archive contains relevant retro event");
    }
  }
  return archives;
}

function exemptDispatchCount(rows: readonly Row[], repo: string, now: number): number {
  const events = rows.filter(
    (row) =>
      get(row, "repo") === repo &&
      typeof get(row, "event") === "string" &&
      DISPATCH_EVENTS.has(String(get(row, "event"))) &&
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
  requireNoSteering(env);
  const assetsPath = resolveAssets(env);
  requirePlainAssets(assetsPath, repo);
  requirePlainPolicy(resolve(env.cwd), env.env);
  const dir = dirname(assetsPath);
  const history: Row[] = [];
  requireCleanArchives(dir, new Set(["retro", "dispatch-exempt"]), history);
  const text = readLedger(join(dir, "ledger.jsonl"));
  if (text === undefined) deferNow("ledger absent");
  const rows = parseRows(text);
  const { open: marker, since } = retroWindow(rows, repo);
  if (marker === undefined) deferNow("no open retro");
  const stamp = get(marker, "ts");
  if (typeof stamp !== "string" || !DIGIT.test(stamp)) deferNow("retro start timestamp");
  const { now, display, elapsedMicros } = reportTime(stamp, rawNow);
  if (elapsedMicros >= RETRO_START_TIMEOUT_MS * 1000) deferNow("retro start is not live");
  const exempt = exemptDispatchCount(rows, repo, now);
  const lines: string[] = [];
  const stats = gateStats(history.concat(rows), {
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
