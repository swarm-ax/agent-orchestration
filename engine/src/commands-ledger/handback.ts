import { resolve } from "node:path";

import { shellQuote } from "../commands-dispatch/pycompat.ts";
import { logAssets } from "../commands/ledger/log-assets.ts";
import { parsePme } from "../commands/review/ledger-fields.ts";
import { parseFlags, pyStrip, text, type Flags, type Spec } from "./argv.ts";
import { expandUser, repoOf } from "./checkout.ts";
import { handbackQuery, plainRef } from "./handback-query.ts";
import { handbackReport, pyRepr } from "./handback-report.ts";
import {
  answerLedger,
  defer as deferFeature,
  rejectInput,
  handled,
  refuse,
  type LedgerCommandResult,
  type LedgerEnv,
} from "./report-refusal.ts";
import { climbs, isAbsent, isInvalidDir, isMissingPath, requireEmptySandbox } from "./sandbox.ts";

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
  dash: ["--report"],
  required: ["--ref"],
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
  ],
};

/** The corrective command the unreadable-report refusal prints (`orch.py handback ...`). */
function rerun(flags: Flags, designBlock = true): string {
  const parts = [
    "orch.py",
    "handback",
    "--report",
    flags.has("--report") ? text(flags, "--report") : "None",
    "--ref",
    text(flags, "--ref"),
  ];
  if (flags.has("--expect-pr")) parts.push("--expect-pr");
  if (designBlock && flags.has("--design-block")) parts.push("--design-block");
  for (const name of PRESERVED) if (flags.has(name)) parts.push(name, text(flags, name));
  return parts.map(shellQuote).join(" ");
}

const PATH_FLAGS = new Set([
  "--report",
  "--receipt",
  "--assets",
  "--repo-dir",
  "--catalog",
  "--ledger",
]);

/** Extra per-occurrence checks `_path_option_type` and `_safe_ref_args` run before last-wins. */
function handbackValue(value: string, name: string): boolean {
  if (PATH_FLAGS.has(name) && pyStrip(value) === "") rejectInput("blank path needs Python");
  if (name === "--ref" && value.includes("://")) deferFeature("--ref URL needs Python");
  return true;
}

function runReport(
  flags: Flags,
  env: LedgerEnv,
  ref: string,
  report: string,
  assetsPath: string,
  repoDir: string,
): LedgerCommandResult {
  if ([report, text(flags, "--receipt"), assetsPath].some(climbs))
    deferFeature("a path with .. needs Python");
  if (report === "-") deferFeature("report from stdin");
  if (isMissingPath(env, report)) {
    requireEmptySandbox({ ...env, assetsPath });
    return handled(1, [
      `action: make ${pyRepr(report)} a readable report and rerun ${rerun(flags)}`,
    ]);
  }
  if (repoDir !== "") deferFeature("repo-dir changes checkout resolution");
  // A sidecar refusal reads the ledger first; every other report reads only the assets.
  let repoKey: ((name: string) => string) | undefined;
  if (!isAbsent(resolve(env.cwd, assetsPath)))
    repoKey = logAssets(env.cwd, assetsPath, env.env ?? {}, true).repoKey;
  const effective = text(flags, "--effective");
  const invalidEffective =
    !flags.has("--design-block") && effective !== "" && parsePme(effective) === undefined;
  return handbackReport(
    { ...env, assetsPath },
    {
      ref,
      report,
      expectPr: flags.has("--expect-pr"),
      designBlock: flags.has("--design-block"),
      runId: text(flags, "--run-id"),
      effective,
      invalidEffective,
      repo: text(flags, "--repo"),
      receipt: text(flags, "--receipt"),
      hasIntakeFlags: INTAKE_FLAGS.some((name) => flags.has(name)),
      rerun: () => rerun(flags, false),
      fallbackRepo: (root) => repoOf("", { cwd: root, env: env.env ?? {} }, repoKey).toLowerCase(),
    },
  );
}

/**
 * `orch.py handback`: flag refusals, archived receipt queries, a missing report file, and
 * handback reports without receipts, plus local receipt intake.
 */
export function runHandback(argv: readonly string[], env: LedgerEnv): LedgerCommandResult {
  return answerLedger("handback", argv, () => {
    const flags = parseFlags(HANDBACK, argv, handbackValue);
    const ref = text(flags, "--ref");
    if (ref.trim() === "")
      return handled(1, [
        `action: replace --ref ${pyRepr(ref)} with the single-line selection ref in ${rerun(flags)}`,
      ]);
    const query = text(flags, "--query");
    const report = text(flags, "--report");
    const others = ["--receipt", "--expect-pr", "--design-block"].some((name) => flags.has(name));
    if ((query === "" && report === "") || (query !== "" && (report !== "" || others)))
      refuse("run handback --ref ITEM with --report FILE or --query errors|summary");
    if (!plainRef.test(ref)) deferFeature("ref needs the cleaning rules");
    const repoDir = text(flags, "--repo-dir");
    if (isInvalidDir(env, repoDir, "repo-dir"))
      return handled(1, [
        `error: invalid --repo-dir ${pyRepr(repoDir)}; expected an existing checkout`,
        `action: set --repo-dir to the existing checkout in ${rerun(flags)}`,
      ]);
    const assetsPath = expandUser(text(flags, "--assets") || env.assetsPath, env.env?.HOME);
    if (assetsPath === undefined)
      rejectInput("cannot expand the assets path", "pass an absolute path to --assets");
    if (query === "summary" || query === "errors") {
      if (QUERY_DEFER_FLAGS.some((name) => flags.has(name)))
        deferFeature("query flag needs Python");
      return handbackQuery(
        { ...env, assetsPath },
        ref,
        query,
        flags.has("--run-id") ? text(flags, "--run-id") : undefined,
      );
    }
    return runReport(flags, env, ref, report, assetsPath, repoDir);
  });
}
