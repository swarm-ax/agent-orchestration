/**
 * `orch.py report` backed by `withLedgerLock` (`<ledger>.write.lock.sqlite`): duplicate detection
 * and `appendLocked` run under the SQLite writers' lock, without porting POSIX `flock`. A
 * lightweight existence/writable/no-symlink preflight still runs on `<ledger>.reports.lock` until
 * PR 5b removes that lock file.
 */
import { resolve } from "node:path";

import { safeRef } from "../commands/ledger/attempt.ts";
import { expandUser } from "../commands/shared/paths.ts";
import { runKey } from "../commands/shared/run-id.ts";
import { isAbsent } from "../commands/shared/sandbox.ts";
import { parseFlags, text, type Spec } from "./argv.ts";
import { configuredReportContext, defaultReportContext, validLanguage } from "./report-host.ts";
import { recordReport, reportLedger } from "./report-lock.ts";
import {
  answerLedger,
  defer as deferFeature,
  rejectInput,
  handled,
  type LedgerCommandResult,
  type LedgerEnv,
} from "./report-refusal.ts";
import { climbs } from "./sandbox.ts";

const REPORT: Spec = {
  command: "report",
  valued: {
    "--event": null,
    "--kind": ["update", "ack", "resource-release", "no-reply"],
    "--ledger": null,
    "--conversation-language": null,
  },
  switches: [],
  required: ["--event", "--kind"],
};

const LEGACY_FLAGS = ["--plan", "--item", "--state", "--repo", "--assets", "--now", "--available"];
const BOARD_HINT = "run orch.py board --mine '<your-thread-id>'";

function formatAction(seen: boolean, silent: boolean, kind: string, language: string): string {
  if (seen || silent) return "action: none";
  const report = `report once in ${language}`;
  return kind === "update" ? `action: ${report}; then ${BOARD_HINT}` : `action: ${report}`;
}

export function runReport(argv: readonly string[], env: LedgerEnv): LedgerCommandResult {
  return answerLedger("report", argv, () => {
    if (argv.some((arg) => LEGACY_FLAGS.includes(arg.split("=", 1)[0] ?? "")))
      deferFeature("report with plan, checkout, or caller overrides");
    const flags = parseFlags(REPORT, argv);
    const assetsPath = expandUser(env.assetsPath, env.env?.HOME);
    if (assetsPath === undefined || assetsPath.startsWith("//") || climbs(assetsPath))
      rejectInput(
        "assets path cannot be resolved safely",
        "set AGENT_ORCHESTRATION_ASSETS to an absolute file path",
      );
    const assets = resolve(env.cwd, assetsPath);
    const context = { ...env, assetsPath };
    const language = text(flags, "--conversation-language");
    if (flags.has("--conversation-language") && !validLanguage(language))
      rejectInput(
        "invalid conversation language",
        "pass a language tag with --conversation-language",
      );

    const event = text(flags, "--event");
    if (!safeRef(event)) {
      if (runKey(event) !== undefined) deferFeature("event id needs Python");
      rejectInput("invalid reporting event ID", "pass a stable event ID with --event");
    }
    const kind = text(flags, "--kind");
    const caller = env.env ?? rejectInput("the caller's environment is unknown");
    const ctx = isAbsent(assets)
      ? defaultReportContext(context, language)
      : configuredReportContext(context, language);
    if (ctx.repo === undefined)
      return handled(1, [
        "action: pass a valid --event ID and a checkout with a canonical repo name",
      ]);
    const silent =
      kind === "no-reply" || ((kind === "ack" || kind === "resource-release") && !ctx.acks);
    const ledger = reportLedger(text(flags, "--ledger"), assets, env.cwd);
    const seen = recordReport({
      ledger,
      repo: ctx.repo,
      event,
      kind,
      silent,
      rotateAt: ctx.rotateAt,
      caller,
      skillVersion: env.skillVersion,
    });
    return handled(0, [formatAction(seen, silent, kind, ctx.language)]);
  });
}
