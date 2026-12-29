// Path filtering and review evidence for compiled reviewer launches (LN-5c, #618): the ports of
// `_review_availability` (orch_policy.py) and `_review` (orch_brief_bridge.py). Reads only.
import { launchBriefPaths } from "../brief-paths.ts";
import * as rev from "../commands/review/entry.ts";
import * as adapters from "../commands/review/round-adapters.ts";
import { admitRound } from "../commands/review/round-admission.ts";
import { splitItems, targetGlob } from "../commands/selection/policy-fields.ts";
import { preference, type YamlMap } from "../core/entry.ts";
import { pythonRegex } from "../parity/regex.ts";
import { shellQuote } from "./pycompat.ts";
import { deferNow, type DispatchEnv } from "./result.ts";

type Row = Record<string, unknown>;

const skipRule = pythonRegex(String.raw`^([A-Za-z0-9._:/-]+?)\s*->\s*([!-~]+)\Z`);

/** Providers whose `Review-skip` glob covers a changed path. Path globs name no single file. */
export function reviewExclusions(
  spec: { role: string; compiled: boolean },
  fields: ReadonlyMap<string, string>,
  paths: readonly string[],
): string[] {
  const rules = fields.get("Review-skip");
  if (rules === undefined || spec.role !== "reviewer" || paths.length === 0) return [];
  // Python strips one `./` in `brief_paths` and another in `_review_availability`.
  const files = spec.compiled
    ? launchBriefPaths(launchBriefPaths(paths)).filter((path) => !rev.hasGlobMagic(path))
    : paths.map((path) => {
        const relative = path.replaceAll("\\", "/");
        return relative.startsWith("./") ? relative.slice(2) : relative;
      });
  const skipped: string[] = [];
  for (const item of splitItems(rules)) {
    const [, provider = "", glob = ""] = skipRule.exec(item) ?? [];
    if (provider === "" || glob.includes("\\") || !targetGlob(glob))
      deferNow("Review-skip rule needs Python");
    const relative = glob.startsWith("./") ? glob.slice(2) : glob;
    if (files.some((file) => rev.globMatch(relative, file))) skipped.push(provider);
  }
  return skipped;
}

type ReviewScope = {
  assets: YamlMap;
  fields: ReadonlyMap<string, string>;
  repoDir: string;
  env: DispatchEnv;
  repo: string;
  /** The ledger label, and `--ref` when given: only an explicit ref goes through admission. */
  ref: string;
  cliRef: string | undefined;
  aliases: adapters.Aliases;
  file: string;
};

function projectOptions(raw: string | undefined): Row {
  if (raw === undefined) return {};
  const options =
    adapters.typed("Review-options", raw)?.[1] === false ? rev.reviewOptionsField(raw) : null;
  return options ?? deferNow("compiled launch needs policy validation");
}

function reviewEntries(scope: ReviewScope): readonly rev.Entry[] {
  const { env, file, repo, cliRef, repoDir } = scope;
  const admission =
    cliRef === undefined
      ? undefined
      : admitRound(
          { ref: cliRef, repo_dir: repoDir, assets: env.assetsPath, ledger: file, brief: true },
          env.cwd,
          env.env ?? {},
        );
  if (admission?.admissionHold(repo) !== undefined) deferNow("review admission needs Python");
  try {
    const entries = rev.ledgerEntries(file, {
      events: ["review-round"],
      strict: true,
      validate: true,
    });
    admission?.verify();
    return entries;
  } catch (error) {
    if (error instanceof rev.MalformedRowError || error instanceof rev.LedgerAccessError)
      deferNow("review ledger needs Python");
    throw error;
  }
}

const reviewRound = (row: Row) => ({
  base: row.base,
  head: row.head,
  result: rev.REVIEW_RESULTS.some((known) => known === row.result) ? row.result : null,
  finding_classes: rev.validFindingClasses(row.finding_classes) ? row.finding_classes : {},
});

/** The brief's `review` input, or the action that refuses the launch. */
export function reviewEvidence(scope: ReviewScope): { error: string } | { review: Row } {
  const { assets, fields, repoDir, env, repo, ref, aliases } = scope;
  const project = projectOptions(fields.get("Review-options"));
  const head = rev.reviewCommit(adapters.checkoutGit({ cwd: repoDir, env: env.env ?? {} }), "HEAD");
  if (head === undefined)
    return { error: "pass --head with a full review commit SHA available in the target checkout" };
  const found = rev.reviewRows(reviewEntries(scope), {
    repo,
    ref,
    event: "review-round",
    names: new Set([repo]),
    aliases,
    validate: true,
    // Without `--ref` Python takes no identity snapshot; with it, `admitRound` proved the rows plain.
    shadowMatch: (_row, admitted) => admitted,
  });
  if (found.kind === "invalid") return { error: found.message };
  // Only the blocking classes are read, so the counts `text` would check do not matter.
  const options = rev.reviewOptions({ map: assets, text: "" }, { "Review-options": project });
  const rerun =
    project.reviewer_runs_ci_suites ?? preference(assets, "review.reviewer_runs_ci_suites");
  const command = ["review-round", "--brief", "--ref", ref, "--repo-dir", ".", "--head", head];
  return {
    review: {
      head,
      // `selectionLedger` admits only local refs, so no forge item can supply passed checks.
      checks: [],
      rerun: rerun === true,
      command: ["orch.py", ...command].map(shellQuote).join(" "),
      blocking: options.after_cap_blocking,
      rounds: found.rows.filter((row) => rev.truthy(row.base)).map(reviewRound),
    },
  };
}
