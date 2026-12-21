import { pythonRegex } from "../parity/regex.ts";
import { parseFlags, text, type Flags, type Spec } from "./argv.ts";
import { plainRef } from "./history.ts";
import { isMissingPath, requireEmptySandbox } from "./sandbox.ts";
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
function rerun(flags: Flags): string {
  const parts = [
    "orch.py",
    "handback",
    "--report",
    text(flags, "--report"),
    "--ref",
    text(flags, "--ref"),
  ];
  for (const switchName of ["--expect-pr", "--design-block"])
    if (flags.has(switchName)) parts.push(switchName);
  for (const name of ["--run-id", "--receipt"])
    if (flags.has(name)) parts.push(name, text(flags, name));
  if (!parts.every((part) => unquoted.test(part)))
    deferNow("the corrective command needs shell quoting");
  return parts.join(" ");
}

/**
 * `orch.py handback` in a sandbox without assets, plans or ledger: the flag refusal, a query with
 * no archived receipt, and a report file that does not exist. Reading, classifying or recording
 * a report defers (the receipt intake needs the engine, the forge and the ledger).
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
    requireEmptySandbox(env);
    if (query !== "")
      refuse("submit a receipt with handback --ref ITEM --report FILE before querying it");
    if (!isMissingPath(env, report)) deferNow("report present or unreadable");
    return handled(1, [`action: make '${report}' a readable report and rerun ${rerun(flags)}`]);
  });
}
