// The plain `retro-check --repo R [--claim C]` report: `show` in orch_retro_report.py, over one
// pass of every ledger segment. Retro settings and aliases of this repository are refused by the
// guards, so the options are Python's defaults and no component routes elsewhere.
import { backlogMicros } from "../../backlog/timestamp.ts";
import {
  deferNow,
  guarded,
  handled,
  type RetroCommandResult,
  type RetroEnv,
} from "../../commands-retro/types.ts";
import { flagStamp } from "../ledger/clock.ts";
import { gateStats, reportGateFriction } from "../ledger/gate-stats.ts";
import { clusterSignatures, formatAdvisories } from "./clusters.ts";
import { auditReport } from "./report-audit.ts";
import { formatBacklogNote } from "./report-backlog.ts";
import { decision, frictionLines, startOf } from "./report-lines.ts";
import { readReport } from "./report-read.ts";
import { exemptCount, retroState } from "./report-state.ts";

const START_TIMEOUT = 6 * 3_600_000;

function report(argv: readonly string[], env: RetroEnv): RetroCommandResult {
  const read = readReport(argv, env);
  const { repo, claim, rawNow, assetsPath, folder, ledger, entries, signed } = read;
  const now = rawNow === undefined ? Date.now() : Date.parse(flagStamp(rawNow));
  const state = retroState(entries, repo, now, claim !== undefined);
  const lines: string[] = [];
  const print = (line: string): void => void lines.push(line);
  const stats = gateStats(
    entries.map(([, row]) => row),
    { repo, since: backlogMicros(state.since), ref: "", routes: new Map() },
  );
  const gates = reportGateFriction(
    stats,
    { gate_manual_clear_ratio: 0.3, gate_min_resolved: 3 },
    print,
  );
  const start = startOf(state.marker?.[1].ts, rawNow);
  const started = start && start.elapsedMicros < START_TIMEOUT * 1000 ? start.display : undefined;
  const marked = state.marker?.[1].claim;
  if (claim !== undefined && (started === undefined || marked !== claim)) {
    print("action: pass the active retro's --claim or start a fresh retro");
    return handled(1, lines);
  }
  if (claim === undefined) {
    const exempt = exemptCount(state.events, now);
    if (exempt > 0) print(`exempt dispatches: ${exempt} in the last 24 h`);
    if (started !== undefined) {
      print(`action: retro already running (started ${started})`);
      return handled(0, lines);
    }
  }
  const audit = auditReport(env, { repo, assetsPath, folder, since: state.cutoff }, entries, now);
  audit.lines.forEach(print);
  let tail = audit.action === "" ? "" : "; follow ledger-check for the reported audit findings";
  const backlog =
    state.rows.length > 0 || state.events.length > 0
      ? formatBacklogNote(env, { repo, assetsPath, ledger, now: rawNow }, entries, state.rows)
      : "";
  // `_shown` keeps a plain repository name of up to 80 characters whole.
  if (frictionLines(state, repo, backlog, print) > 0)
    tail += "; classify unknown friction when grouping evidence for filing";
  formatAdvisories(clusterSignatures(signed)).forEach(print);
  if (gates) tail += "; review gate clears in the next retro (history --gates)";
  print(decision(state, rawNow, claim, repo, { audit: audit.action, gates, tail }));
  if (!lines.every((line) => line.isWellFormed())) deferNow("lone surrogate");
  return handled(0, lines);
}

export function runPlainReport(argv: readonly string[], env: RetroEnv): RetroCommandResult {
  return guarded(() => report(argv, env), "the retro report needs Python");
}
