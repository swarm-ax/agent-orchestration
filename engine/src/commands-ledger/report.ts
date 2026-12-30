/**
 * `orch.py report` backed by `withLedgerLock` (`<ledger>.write.lock.sqlite`): duplicate detection
 * and `appendLocked` run under the SQLite writers' lock, without porting POSIX `flock`. A
 * lightweight existence/writable/no-symlink preflight still runs on `<ledger>.reports.lock` until
 * PR 5b removes that lock file.
 */
import { resolve } from "node:path";

import { safeRef } from "../commands/ledger/attempt.ts";
import { flagStamp } from "../commands/ledger/clock.ts";
import { SKIP_NOTE, unlocatedNow } from "../commands/ledger/common.ts";
import { blankPathOption } from "../commands/shared/blank-path.ts";
import { isAbsent } from "../commands/shared/sandbox.ts";
import { shellQuote } from "../supervision/text.ts";
import { parseFlags, text, type Spec } from "./argv.ts";
import { configuredReportContext, defaultReportContext } from "./report-host.ts";
import { recordedReport, recordReport, reportLedger } from "./report-lock.ts";
import { climbs } from "./sandbox.ts";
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

/** Declared so the parser knows them; what they change is Python's. */
const UNPORTED =
  "--available --repo --repo-dir --conversation-language --plan --item --state --full".split(" ");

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
  // Python repeats a given `--assets` in the board command it prints.
  const kept = assets === "" ? "" : ` --assets ${shellQuote(assets)}`;
  return kind === "update" ? `action: ${report}; then ${BOARD_HINT}${kept}` : `action: ${report}`;
}

export function runReport(argv: readonly string[], input: LedgerEnv): LedgerCommandResult {
  return guarded(() => {
    if (blankPathOption(argv, ["--assets", "--ledger"])) deferNow("blank path needs Python");
    const flags = parseFlags(REPORT, argv);
    const unported = UNPORTED.find((name) => flags.has(name));
    if (unported !== undefined) deferNow(`${unported} needs Python`);
    const given = text(flags, "--assets");
    const env = given === "" ? input : { ...input, assetsPath: given };
    const assets = resolve(env.cwd, env.assetsPath);
    if (env.assetsPath.startsWith("~") || env.assetsPath.startsWith("//") || climbs(env.assetsPath))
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
    const now = text(flags, "--now");
    const ts = now === "" ? undefined : flagStamp(now);
    if (unlocatedNow(flags, { env: caller })) {
      const recorded = recordedReport(ledger, ctx.repo, event);
      return handled(0, [SKIP_NOTE, formatAction(recorded, silent, kind, ctx.language, given)]);
    }
    const seen = recordReport({
      ...(ts === undefined ? {} : { ts }),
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
