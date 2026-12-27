/**
 * `orch.py report` for an event the ledger already records: Python then prints
 * `action: none` and appends nothing. A new event defers: Python holds `<ledger>.reports.lock` (a
 * `flock` the engine cannot take) around its duplicate check, so only Python may append the row.
 */
import { closeSync, constants, fstatSync, openSync } from "node:fs";
import { resolve } from "node:path";

import { safeRef } from "../commands/ledger/attempt.ts";
import { isAbsent } from "../commands/shared/sandbox.ts";
import { parseFlags, text, type Spec } from "./argv.ts";
import { repoName } from "./checkout.ts";
import { configuredReportRepo, recordedReport, reportLedger } from "./report-host.ts";
import { climbs } from "./sandbox.ts";
import { deferNow, guarded, handled, type LedgerCommandResult, type LedgerEnv } from "./types.ts";

const REPORT: Spec = {
  command: "report",
  valued: {
    "--event": null,
    "--kind": ["update", "ack", "resource-release", "no-reply"],
    "--ledger": null,
  },
  switches: [],
  required: ["--event", "--kind"],
};

/**
 * Python opens `<ledger>.reports.lock` before it reads a row and refuses when it cannot. A lock that
 * is absent (Python creates it), not a plain file or not openable for writing is Python's to answer.
 */
function requireReportsLock(ledger: string): void {
  const { O_RDWR, O_APPEND, O_NOFOLLOW, O_NONBLOCK } = constants;
  let fd = -1;
  let plain = false;
  try {
    fd = openSync(`${ledger}.reports.lock`, O_RDWR | O_APPEND | O_NOFOLLOW | O_NONBLOCK);
    plain = fstatSync(fd).isFile();
  } catch {
    // ENOENT, EISDIR, ELOOP, EACCES, ...: all end in the deferral below
  }
  if (fd >= 0) closeSync(fd);
  if (!plain) deferNow("the report lock needs Python");
}

export function runReport(argv: readonly string[], env: LedgerEnv): LedgerCommandResult {
  return guarded(() => {
    const flags = parseFlags(REPORT, argv);
    const assets = resolve(env.cwd, env.assetsPath);
    if (env.assetsPath.startsWith("~") || env.assetsPath.startsWith("//") || climbs(env.assetsPath))
      deferNow("assets path needs Python");
    const event = text(flags, "--event");
    if (!safeRef(event)) deferNow("event id needs Python");
    const repo = isAbsent(assets) ? repoName(env) : configuredReportRepo(env);
    const real = reportLedger(text(flags, "--ledger"), assets, env.cwd);
    if (!recordedReport(real, repo, event))
      deferNow("a report appends to the ledger and only Python holds its report lock");
    requireReportsLock(real);
    return handled(0, ["action: none"]);
  });
}
