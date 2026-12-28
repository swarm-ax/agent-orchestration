import { resolve } from "node:path";

import { logAssets } from "../commands/ledger/log-assets.ts";
import { repoOf } from "../commands/ledger/log-repo.ts";
import { isAbsent } from "../commands/shared/sandbox.ts";
import { pythonRegex } from "../parity/regex.ts";
import { parseFlags, text, type Flags, type Spec } from "./argv.ts";
import { handbackQuery, plainRef } from "./handback-query.ts";
import { handbackReport, pyRepr } from "./handback-report.ts";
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
    "--assets": null,
  },
  switches: ["--expect-pr", "--design-block"],
  required: ["--ref"],
};

/** What `shlex.join` leaves unquoted, so a corrective command shows the value as typed. */
const unquoted = pythonRegex(String.raw`^[A-Za-z0-9_@%+=:,./-]+\Z`);
const ascii = pythonRegex(String.raw`^[\x00-\x7f]*\Z`);

/** Python's `shlex.quote` for ASCII command arguments; non-ASCII defers. */
function shlexQuote(part: string): string {
  if (!ascii.test(part)) deferNow("the corrective command needs shell quoting");
  return part === "" ? "''" : unquoted.test(part) ? part : `'${part.replaceAll("'", "'\"'\"'")}'`;
}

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
  return parts.map(shlexQuote).join(" ");
}

/** The repository aliases a report reads, after the guards a `--receipt` sidecar needs. */
function reportRepoKey(
  env: LedgerEnv,
  sidecar: string | undefined,
): ((name: string) => string) | undefined {
  if (sidecar !== undefined) {
    // Python opens `""` as a directory and expands `~`; neither is the file this engine would read.
    if (sidecar === "" || sidecar.startsWith("~"))
      deferNow("an empty or home sidecar path needs Python");
    // A missing sidecar's refusal reads the ledger first; every other report reads only the assets.
    if (isAbsent(resolve(env.cwd, sidecar))) {
      requireEmptySandbox(env);
      return undefined;
    }
  }
  if (env.assetsPath.startsWith("~")) deferNow("assets present or unreadable");
  if (isAbsent(resolve(env.cwd, env.assetsPath))) return undefined;
  return logAssets(env.cwd, env.assetsPath, env.env ?? {}, true).repoKey;
}

/**
 * `orch.py handback`: flag refusals, archived receipt queries, a missing report file, non-logging
 * reports and the local receipt intake (including on real hosts with `assets.yaml`). Anything that
 * needs a forge, a PR binding or a `complete` row defers.
 */
export function runHandback(argv: readonly string[], env: LedgerEnv): LedgerCommandResult {
  return guarded(() => {
    const flags = parseFlags(HANDBACK, argv);
    const ref = text(flags, "--ref");
    if (ref.trim() === "") deferNow("blank ref");
    const query = text(flags, "--query");
    const report = text(flags, "--report");
    if (query === "" && flags.has("--assets")) deferNow("flag needs argparse");
    const others = ["--receipt", "--expect-pr", "--design-block"].some((name) => flags.has(name));
    if ((query === "" && report === "") || (query !== "" && (report !== "" || others)))
      refuse("run handback --ref ITEM with --report FILE or --query errors|summary");
    if (!plainRef.test(ref)) deferNow("ref needs the cleaning rules");
    if (query === "summary" || query === "errors")
      return handbackQuery(
        { ...env, assetsPath: text(flags, "--assets") || env.assetsPath },
        ref,
        query,
        flags.has("--run-id") ? text(flags, "--run-id") : undefined,
      );
    const receipt = text(flags, "--receipt");
    if ([report, receipt, env.assetsPath].some(climbs)) deferNow("a path with .. needs Python");
    if (isMissingPath(env, report)) {
      requireEmptySandbox(env);
      return handled(1, [
        `action: make ${pyRepr(report)} a readable report and rerun ${rerun(flags)}`,
      ]);
    }
    const repoKey = reportRepoKey(env, flags.has("--receipt") ? receipt : undefined);
    return handbackReport(env, {
      ref,
      report,
      expectPr: flags.has("--expect-pr"),
      designBlock: flags.has("--design-block"),
      runId: text(flags, "--run-id"),
      receipt,
      rerun: () => rerun(flags, false),
      fallbackRepo: (root) => repoOf("", { cwd: root, env: env.env ?? {} }, repoKey).toLowerCase(),
    });
  });
}
