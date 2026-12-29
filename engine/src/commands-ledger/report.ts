/**
 * `orch.py report` backed by `withLedgerLock` (`<ledger>.write.lock.sqlite`): duplicate detection
 * and `appendLocked` run under the SQLite writers' lock, without porting POSIX `flock`. A
 * lightweight existence/writable/no-symlink preflight still runs on `<ledger>.reports.lock` until
 * PR 5b removes that lock file.
 */
import { resolve } from "node:path";

import { safeRef } from "../commands/ledger/attempt.ts";
import { isAbsent } from "../commands/shared/sandbox.ts";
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
import { configuredReportContext, defaultReportContext } from "./report-host.ts";
import { recordedReport, recordReport, reportLedger } from "./report-lock.ts";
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
  seen: boolean,
  silent: boolean,
  kind: string,
  language: string,
  assets: string,
): string {
  if (seen || silent) return "action: none";
  const report = `report once in ${language}`;
  if (kind !== "update") return `action: ${report}`;
  return `action: ${report}; then ${BOARD_HINT}${keptAssets(assets)}`;
}

export function runReport(argv: readonly string[], input: LedgerEnv): LedgerCommandResult {
  return guarded(() => {
    const unported =
      "--available --repo --repo-dir --conversation-language --plan --item --state --full";
    const { flags, env, given } = parseLocated(REPORT, argv, input, unported);
    const assets = resolve(env.cwd, env.assetsPath);
    if (env.assetsPath.startsWith("~") || env.assetsPath.startsWith("//"))
      deferNow("assets path needs Python");
    const event = text(flags, "--event");
    if (!safeRef(event)) deferNow("event id needs Python");
    const kind = text(flags, "--kind");
    const caller =
      env.env ??
      refuse(
        "rerun report from the reporting checkout",
        "error: the caller environment is unavailable",
      );
    const clock = reportClock(caller, new Date());
    const now = text(flags, "--now");
    const ts = now === "" ? clock : flagStamp(now);
    const ctx = isAbsent(assets)
      ? defaultReportContext(env)
      : configuredReportContext({ ...env, env: caller });
    if (ctx.repo === undefined)
      return handled(1, [
        "action: pass a valid --event ID and a checkout with a canonical repo name",
      ]);
    const silent =
      kind === "no-reply" || ((kind === "ack" || kind === "resource-release") && !ctx.acks);
    const ledger = reportLedger(text(flags, "--ledger"), assets, env.cwd);
    if (unlocatedNow(flags, caller)) {
      const recorded = recordedReport(ledger, ctx.repo, event, [SKIP_NOTE]);
      return handled(0, [SKIP_NOTE, formatAction(recorded, silent, kind, ctx.language, given)]);
    }
    const seen = recordReport({
      ts,
      ledger,
      repo: ctx.repo,
      event,
      kind,
      silent,
      rotateAt: ctx.rotateAt,
      caller,
      skillVersion: env.skillVersion,
    });
    return handled(0, [formatAction(seen, silent, kind, ctx.language, given)]);
  });
}
