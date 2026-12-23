import { resolve } from "node:path";

import { isAbsent } from "../commands/shared/sandbox.ts";
import { pythonRegex } from "../parity/regex.ts";
import { parseFlags, text, type Flags, type Spec } from "./argv.ts";
import { handbackReport } from "./handback-report.ts";
import { plainRef } from "./history.ts";
import { climbs, isMissingPath, requireEmptySandbox } from "./sandbox.ts";
import {
  deferNow,
  guarded,
  handled,
  refuse,
  type LedgerCommandResult,
  type LedgerEnv,
} from "./types.ts";

const HANDBACK: Spec = {
  command: "handback",
  valued: {
    "--ref": null,
    "--query": ["errors", "summary"],
    "--report": null,
    "--receipt": null,
    "--run-id": null,
  },
  switches: ["--expect-pr", "--design-block"],
  required: ["--ref"],
};

/** What `shlex.join` leaves unquoted, so a corrective command shows the value as typed. */
const unquoted = pythonRegex(String.raw`^[A-Za-z0-9@%+=:,./-]+\Z`);

/** The corrective command the unreadable-report refusal prints (`orch.py handback ...`). */
function rerun(flags: Flags, designBlock = true): string {
  const parts = [
    "orch.py",
    "handback",
    "--report",
    text(flags, "--report"),
    "--ref",
    text(flags, "--ref"),
  ];
  if (flags.has("--expect-pr")) parts.push("--expect-pr");
  if (designBlock && flags.has("--design-block")) parts.push("--design-block");
  for (const name of ["--run-id", "--receipt"])
    if (flags.has(name)) parts.push(name, text(flags, name));
  if (!parts.every((part) => unquoted.test(part)))
    deferNow("the corrective command needs shell quoting");
  return parts.join(" ");
}

/**
 * `orch.py handback` without assets: the flag refusals, a query with no archived receipt, a report
 * file that does not exist, and a `DONE` or `ESCALATE` report without a receipt. Anything that
 * records a row or runs the receipt engine defers.
 */
export function runHandback(argv: readonly string[], env: LedgerEnv): LedgerCommandResult {
  return guarded(() => {
    const flags = parseFlags(HANDBACK, argv);
    const ref = text(flags, "--ref");
    if (ref.trim() === "") deferNow("blank ref");
    const query = text(flags, "--query");
    const report = text(flags, "--report");
    const others = ["--receipt", "--expect-pr", "--design-block"].some((name) => flags.has(name));
    if ((query === "" && report === "") || (query !== "" && (report !== "" || others)))
      refuse("run handback --ref ITEM with --report FILE or --query errors|summary");
    if (!plainRef.test(ref)) deferNow("ref needs the cleaning rules");
    if (query !== "") {
      requireEmptySandbox(env);
      refuse("submit a receipt with handback --ref ITEM --report FILE before querying it");
    }
    if ([report, text(flags, "--receipt"), env.assetsPath].some(climbs))
      deferNow("a path with .. needs Python");
    if (isMissingPath(env, report)) {
      requireEmptySandbox(env);
      return handled(1, [`action: make '${report}' a readable report and rerun ${rerun(flags)}`]);
    }
    if (!unquoted.test(report)) deferNow("report path needs quoting");
    // A sidecar refusal reads the ledger first; every other report reads only the assets.
    if (flags.has("--receipt")) requireEmptySandbox(env);
    else if (env.assetsPath.startsWith("~") || !isAbsent(resolve(env.cwd, env.assetsPath)))
      deferNow("assets present or unreadable");
    return handbackReport(env, {
      ref,
      report,
      expectPr: flags.has("--expect-pr"),
      designBlock: flags.has("--design-block"),
      runId: text(flags, "--run-id"),
      receipt: text(flags, "--receipt"),
      rerun: () => rerun(flags, false),
    });
  });
}
