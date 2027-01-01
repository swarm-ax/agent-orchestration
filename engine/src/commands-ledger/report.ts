/**
 * `orch.py report` backed by `withLedgerLock` (`<ledger>.write.lock.sqlite`): duplicate detection
 * and `appendLocked` run under the SQLite writers' lock, without porting POSIX `flock`. A
 * lightweight existence/writable/no-symlink preflight still runs on `<ledger>.reports.lock` until
 * PR 5b removes that lock file.
 */
import { resolve } from "node:path";

import { shellQuote } from "../supervision/text.ts";
import {
  parseLocated,
  text,
  type Spec,
  flagStamp,
  keptAssets,
  SKIP_NOTE,
  unlocatedNow,
} from "./location.ts";
import { reportClock } from "./report-clock.ts";
import { reportContext, reportLanguage } from "./report-host.ts";
import { scanReport, recordReport, reportLedger, type ReportMatches } from "./report-lock.ts";
import { reportPlan, type PlanRefresh } from "./report-plan.ts";
import { localReportEvent } from "./report-row.ts";
import {
  deferNow,
  guarded,
  handled,
  refuse,
  type LedgerCommandResult,
  type LedgerEnv,
} from "./types.ts";

const REPORT: Spec = {
  command: "report",
  valued: {
    "--event": null,
    "--kind": ["update", "ack", "resource-release", "no-reply"],
    "--ledger": null,
    "--assets": null,
    "--now": null,
    "--available": null,
    "--repo": null,
    "--repo-dir": null,
    "--conversation-language": null,
    "--plan": null,
    "--item": null,
    "--state": null,
  },
  switches: ["--full"],
  required: ["--event", "--kind"],
};

const BOARD_HINT = "run orch.py board --mine '<your-thread-id>'";

function formatAction(
  { seen, refreshed }: ReportMatches,
  silent: boolean,
  kind: string,
  language: string,
  contextFlags: string,
  refresh: PlanRefresh | undefined,
): string {
  const actions: string[] = [];
  if (refresh !== undefined) {
    if (refresh.key === undefined) {
      actions.push(refresh.action);
    } else if (!seen && !refreshed) {
      actions.push(
        "record the current state: fill <item-id> and <current-state>, then run " +
          `orch.py item ${shellQuote(refresh.path)} '<item-id>' --state '<current-state>'${contextFlags}`,
      );
    }
  }
  if (!seen && !silent) {
    actions.push(`report once in ${language}`);
    if (kind === "update") actions.push(BOARD_HINT + contextFlags);
  }
  return "action: " + (actions.join("; then ") || "none");
}

function reportingCaller(env: LedgerEnv, checkout: string | undefined) {
  if (env.env !== undefined) return env.env;
  if (checkout !== undefined) deferNow("explicit reporting checkout needs the caller environment");
  return refuse(
    "rerun report from the reporting checkout",
    "error: the caller environment is unavailable",
  );
}

function planRefresh(
  flags: Parameters<typeof text>[0],
  env: LedgerEnv & { env: NonNullable<LedgerEnv["env"]> },
  ctx: ReturnType<typeof reportContext>,
  options: { kind: string; when: number; fixedClock: boolean; checkout: string | undefined },
): PlanRefresh | undefined {
  const hasItem = flags.has("--item");
  const hasState = flags.has("--state");
  const item = hasItem ? text(flags, "--item") : undefined;
  const state = hasState ? text(flags, "--state") : undefined;
  const plan = text(flags, "--plan");
  if (
    (hasItem || hasState) &&
    !(item !== undefined && item !== "" && state !== undefined && state !== "" && plan !== "")
  )
    refuse("pass --plan, --item and --state together for an item update");
  if (plan === "") return undefined;
  return reportPlan(env, ctx, plan, { ...options, item, state });
}

export function runReport(argv: readonly string[], input: LedgerEnv): LedgerCommandResult {
  return guarded(() => {
    const unported = "--available --full";
    const { flags, env, given } = parseLocated(REPORT, argv, input, unported);
    if (flags.has("--repo") && flags.has("--repo-dir")) deferNow("repeated checkout needs Python");
    const checkout = text(flags, "--repo") || text(flags, "--repo-dir") || undefined;
    const assets = resolve(env.cwd, env.assetsPath);
    if (env.assetsPath.startsWith("~") || env.assetsPath.startsWith("//"))
      deferNow("assets path needs Python");
    const event = text(flags, "--event");
    if (!localReportEvent(event)) deferNow("event id needs Python");
    const kind = text(flags, "--kind");
    const caller = reportingCaller(env, checkout);
    const wall = new Date();
    const clock = reportClock(caller, wall);
    const now = text(flags, "--now");
    const ts = now === "" ? clock : flagStamp(now);
    const ctx = reportContext({ ...env, env: caller }, checkout);
    const language = reportLanguage(ctx.language, text(flags, "--conversation-language"));
    if (ctx.repo === undefined)
      return handled(1, [
        "action: pass a valid --event ID and a checkout with a canonical repo name",
      ]);
    const silent =
      kind === "no-reply" || ((kind === "ack" || kind === "resource-release") && !ctx.acks);
    const refresh = planRefresh(flags, { ...env, env: caller }, ctx, {
      kind,
      when: now === "" ? wall.getTime() : Date.parse(ts),
      fixedClock: now !== "",
      checkout,
    });
    const ledger = reportLedger(text(flags, "--ledger"), assets, env.cwd);
    const contextFlags =
      keptAssets(given) + (checkout === undefined ? "" : ` --repo ${shellQuote(checkout)}`);
    if (unlocatedNow(flags, caller)) {
      const recorded = scanReport(ledger, ctx.repo, event, [SKIP_NOTE], refresh?.key);
      return handled(0, [
        SKIP_NOTE,
        formatAction(recorded, silent, kind, language, contextFlags, refresh),
      ]);
    }
    const recorded = recordReport({
      ts,
      refreshKey: refresh?.key,
      ledger,
      repo: ctx.repo,
      event,
      kind,
      silent,
      rotateAt: ctx.rotateAt,
      caller,
      skillVersion: env.skillVersion,
    });
    return handled(0, [formatAction(recorded, silent, kind, language, contextFlags, refresh)]);
  });
}
