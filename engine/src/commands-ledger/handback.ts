import { resolve } from "node:path";

import { isPrintable } from "../commands-dispatch/pycompat.ts";
import { logAssets } from "../commands/ledger/log-assets.ts";
import { logCheckoutRepo } from "../commands/ledger/log-repo.ts";
import { pyStrip, text, type Flags, type Spec } from "./argv.ts";
import { handbackFlags, rerun, safeArguments } from "./handback-argv.ts";
import { handbackQuery, plainRef } from "./handback-query.ts";
import { handbackReport, pyRepr } from "./handback-report.ts";
import { climbs, isAbsent, isInvalidDir, isMissingPath, requireEmptySandbox } from "./sandbox.ts";
import { deferNow, guarded, handled, type LedgerCommandResult, type LedgerEnv } from "./types.ts";

/** Flags preserved by `orch_handback.py`'s `rerun()` helper, in Python's exact order. */
const PRESERVED: readonly string[] = [
  "--repo",
  "--repo-dir",
  "--run-id",
  "--effective",
  "--candidates",
  "--assets",
  "--catalog",
  "--ledger",
  "--now",
  "--receipt",
];
const HANDBACK: Spec = {
  command: "handback",
  valued: {
    "--ref": null,
    "--query": ["errors", "summary"],
    "--report": null,
    "--receipt": null,
    "--run-id": null,
    "--effective": null,
    "--candidates": null,
    "--repo": null,
    "--repo-dir": null,
    "--assets": null,
    "--catalog": null,
    "--ledger": null,
    "--now": null,
  },
  switches: ["--expect-pr", "--design-block"],
  required: ["--ref"],
  dash: ["--report"],
  lastWins: [
    "--ref",
    "--query",
    "--report",
    "--receipt",
    "--run-id",
    "--effective",
    "--candidates",
    "--repo",
    "--repo-dir",
    "--assets",
    "--catalog",
    "--ledger",
    "--now",
    "--expect-pr",
    "--design-block",
  ],
};

/** Flags that alter receipt intake or ledger-backed resolution and still defer there. */
const INTAKE_FLAGS: readonly string[] = [
  "--repo",
  "--repo-dir",
  "--effective",
  "--candidates",
  "--catalog",
  "--ledger",
  "--now",
];
/** Flags that alter which repository or ledger `--query` resolves against. */
const QUERY_DEFER_FLAGS: readonly string[] = ["--repo", "--repo-dir", "--ledger"];

function runReport(
  flags: Flags,
  env: LedgerEnv,
  ref: string,
  report: string,
  assetsPath: string,
  repoDir: string,
): LedgerCommandResult {
  if (assetsPath.startsWith("~")) deferNow("assets present or unreadable");
  if ([report, text(flags, "--receipt"), assetsPath].some(climbs))
    deferNow("a path with .. needs Python");
  if (report !== "-" && isMissingPath(env, report)) {
    requireEmptySandbox({ ...env, assetsPath });
    return handled(1, [
      `action: make ${pyRepr(report)} a readable report and rerun ${rerun(flags, PRESERVED)}`,
    ]);
  }
  if (repoDir !== "") deferNow("repo-dir changes checkout resolution");
  // A sidecar refusal reads the ledger first; every other report reads only the assets.
  const assets = isAbsent(resolve(env.cwd, assetsPath))
    ? undefined
    : logAssets(env.cwd, assetsPath, env.env ?? {}, true);
  return handbackReport(
    { ...env, assetsPath },
    {
      ref,
      report,
      expectPr: flags.has("--expect-pr"),
      designBlock: flags.has("--design-block"),
      runId: text(flags, "--run-id"),
      effective: text(flags, "--effective"),
      repo: text(flags, "--repo"),
      receipt: text(flags, "--receipt"),
      hasIntakeFlags: INTAKE_FLAGS.some((name) => flags.has(name)),
      rerun: () => rerun(flags, PRESERVED, false),
      flags,
      assets,
      rerunDesign: () => rerun(flags, PRESERVED),
      ledgerRepo: (root) =>
        logCheckoutRepo({ cwd: root, env: env.env ?? {} }, assets?.repoKey ?? ((name) => name)),
    },
  );
}

export function runHandback(argv: readonly string[], env: LedgerEnv): LedgerCommandResult {
  return guarded(() => {
    const { args, advisory } = safeArguments(argv);
    const result = handbackCommand(handbackFlags(args, HANDBACK), env);
    return result.status === "handled"
      ? {
          status: "handled",
          exitCode: result.exitCode,
          stdout: result.stdout,
          stderr: advisory + result.stderr,
        }
      : result;
  });
}

function handbackCommand(flags: Flags, env: LedgerEnv): LedgerCommandResult {
  const ref = text(flags, "--ref");
  if (pyStrip(ref) === "" || !isPrintable(ref))
    return handled(1, [
      `action: replace --ref ${pyRepr(ref)} with the single-line selection ref in ${rerun(flags, PRESERVED)}`,
    ]);
  const query = text(flags, "--query");
  const report = text(flags, "--report");
  const others = ["--receipt", "--expect-pr", "--design-block"].some((name) => flags.has(name));
  if ((query === "" && report === "") || (query !== "" && (report !== "" || others)))
    return handled(1, [
      "action: run handback --ref ITEM with --report FILE or --query errors|summary",
    ]);
  const repoDir = text(flags, "--repo-dir");
  if (isInvalidDir(env, repoDir, "repo-dir"))
    return handled(1, [
      `error: invalid --repo-dir ${pyRepr(repoDir)}; expected an existing checkout`,
      `action: set --repo-dir to the existing checkout in ${rerun(flags, PRESERVED)}`,
    ]);
  const assetsPath = text(flags, "--assets") || env.assetsPath;
  if (query === "summary" || query === "errors") {
    if (!plainRef.test(ref)) deferNow("ref needs the cleaning rules");
    if (QUERY_DEFER_FLAGS.some((name) => flags.has(name))) deferNow("query flag needs Python");
    return handbackQuery(
      { ...env, assetsPath },
      ref,
      query,
      flags.has("--run-id") ? text(flags, "--run-id") : undefined,
    );
  }
  return runReport(flags, env, ref, report, assetsPath, repoDir);
}
