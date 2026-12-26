// The review-round command layer before the ledger: `_review_round`'s argument checks up to its
// ledger snapshot (`validate_land_args`, the self-review and run-ID rules, the Repo-name and checkout
// checks, the skill hold and the identity admission hold), `review_result` with its repeat command,
// `review_report_contract`, and `_load_selection`'s binding of `--selection` (A2b). The target, the
// checkout, the repository name and the router run through hooks; the Python command stays
// authoritative (not wired into cli.ts).
import { strip } from "../../core/yaml.ts";
import { optStr, orchCommand } from "../landing/command.ts";
import type { LandArgs } from "../landing/command.ts";
import { validRepoName } from "../landing/identity.ts";
import { truthy } from "./projection.ts";
import { Defer, expandUser } from "./report-text.ts";
import {
  findingCounts,
  readReviewReport,
  REVIEW_FINDING_CLASSES,
  REVIEW_NONBLOCKING_CLASSES,
  REVIEW_RESULTS,
} from "./report.ts";
import type { FindingCounts, ReportItem } from "./report.ts";
import { runKey } from "./resolutions.ts";
import { loadSelection, type SelectionPorts } from "./selection-load.ts";

type Args = Readonly<Record<string, unknown>>;
/** `_load_selection`'s reads for the round's arguments (A2a's SelectionPorts); a round without
 *  them defers `--selection`. */
export type SelectionReads = (a: Args, root: string) => SelectionPorts;

/** `review_report_contract`: the report headers a reviewer brief asks for. */
export const reviewReportContract = (): readonly string[] => [
  "REVIEWER ONLY: Start the report with these headers, using one verdict and actual counts.",
  "VERDICT: " +
    REVIEW_RESULTS.join("|") +
    " (use findings + regression-vs-base on round 1 or vs base; regression only after a prior fix)",
  "FINDINGS: CLASS=COUNT ... (required for findings; clean permits positive counts only for " +
    REVIEW_NONBLOCKING_CLASSES.join(" or ") +
    "); when VERDICT is not clean, also include a separate line starting with ITEMS: " +
    "<id>:<class>:<real|ci|contrived> ... (e.g. ITEMS: F1:security:real F2:accepted-risk:contrived)",
  "Finding classes: " + REVIEW_FINDING_CLASSES.join(", "),
];

/** A string argument, as argparse gives it; anything else is not a parsed command line. */
function text(a: LandArgs, name: string): string {
  const value = a[name];
  if (typeof value !== "string") throw new Defer(`--${name} is not a string`);
  return value;
}

/** A repeatable argument (`action="append"`), as argparse gives it. */
function texts(a: LandArgs, name: string): readonly string[] {
  const value = a[name] ?? [];
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string"))
    throw new Defer(`--${name} is not a list of strings`);
  return value;
}

const IMPORT_PRESERVED =
  "repo repo_dir base head delta_from rebase_from merge_from implementer report forge_state available assets catalog ledger now".split(
    " ",
  );

/** `_repeat_report_import`: the command that imports the same report again. */
export function repeatReportImport(a: LandArgs): string {
  const identity = truthy(a.selection) ? ["selection"] : ["run_id", "reviewer"];
  const evidence = texts(a, "evidence").flatMap((value) => ["--evidence", value]);
  const args = ["--ref", text(a, "ref"), "--from-report", text(a, "from_report"), ...evidence];
  if (truthy(a.dirty)) args.push("--dirty");
  return orchCommand(a, "review-round", args, [...identity, ...IMPORT_PRESERVED]);
}

export type ReviewResultOutcome =
  | {
      readonly kind: "result";
      readonly result: unknown;
      readonly counts: FindingCounts;
      readonly unexecuted: readonly string[];
      readonly items: readonly ReportItem[];
      readonly advisories: readonly string[];
    }
  | {
      readonly kind: "invalid";
      readonly message: string;
      /** The corrected headers: a `ReportFormatError`; without them, a plain `ValueError`. */
      readonly example?: readonly [string, string];
      readonly advisories: readonly string[];
    };

/** `review_result`: the verdict and counts from `--result`/`--finding-class` or `--from-report`. */
export function reviewResult(a: LandArgs, home: string | undefined): ReviewResultOutcome {
  if (!truthy(a.from_report)) {
    const counted = findingCounts(texts(a, "finding_class"));
    if (counted.kind === "defer") throw new Defer(counted.reason);
    if (counted.kind === "invalid")
      return { kind: "invalid", message: counted.message, advisories: [] };
    const result = a.result ?? null;
    return {
      kind: "result",
      result,
      counts: counted.counts,
      unexecuted: [],
      items: [],
      advisories: [],
    };
  }
  if ((a.result !== undefined && a.result !== null) || truthy(a.finding_class))
    return {
      kind: "invalid",
      message: "use --from-report or --result and --finding-class",
      advisories: [],
    };
  const report = readReviewReport(text(a, "from_report"), home);
  if (report.kind === "defer") throw new Defer(report.reason);
  if (report.kind === "report") return { ...report, kind: "result" };
  const { message, example, advisories } = report;
  if (!report.blocking) return { kind: "invalid", message, example, advisories };
  const resolves = truthy(a.resolves) ? "; omit --resolves while blocking findings remain" : "";
  const repeat = `${message}${resolves}; then run ${repeatReportImport(a)}`;
  return { kind: "invalid", message: repeat, example, advisories };
}

/** What `_review_round` reads before and at its ledger snapshot. */
export interface PreLedgerHooks {
  /** `_assets_at` and `_repo_aliases`, read (and able to raise) before the Repo-name check. */
  readonly readAssets: () => void;
  /** HOME, for `os.path.expanduser` of `--repo-dir`. */
  readonly home: string | undefined;
  /** `os.path.isdir`. */
  readonly isDir: (path: string) => boolean;
  /** `core._default_repo_dir()`. */
  readonly defaultRepoDir: () => string;
  /** `round_target(core, a, repo_dir, assets)`'s `skill_hold`, or undefined. */
  readonly skillHold: (repoDir: string) => string | undefined;
  /** `core._log_repo(a, aliases, repo_dir)`. */
  readonly logRepo: (repoDir: string) => string | undefined;
  /** The identity router's `admission_hold(core, repo=..., path=..., reader="review-round")`. */
  readonly admissionHold: (repo: string) => string | undefined;
}

export type PreLedger =
  | { readonly kind: "exit"; readonly rc: number; readonly lines: readonly string[] }
  | { readonly kind: "round"; readonly repo: string; readonly repoDir: string };

const exit = (rc: number, line: string): PreLedger => ({ kind: "exit", rc, lines: [line] });
const action = (rc: number, line: string): PreLedger => exit(rc, "action: " + line);

const INSPECTION = ["text_only", "brief", "cap", "close_and_redesign"];
const RECEIPT =
  "adjudicate result reviewer implementer report finding_class evidence dirty resolves from_report";
const given = (value: unknown) => value !== undefined && value !== null;

/** `validate_land_args`: `--land` needs an independent round and an adapter. */
function landHold(a: LandArgs): PreLedger | undefined {
  if (a.land !== true) return undefined;
  if (["self_review", ...INSPECTION].some((name) => truthy(a[name])))
    return action(
      1,
      "--land requires an independent review round; remove --land or record the review round first",
    );
  if (truthy(optStr(a, "adapter"))) return undefined;
  return exit(
    3,
    "held:adapter-required: --land requires --adapter ADAPTER; action: rerun the original review-round command with --adapter ADAPTER (or omit --land to record only)",
  );
}

/** The self-review rules: a pass records no resolutions, report or review evidence. */
function selfHold(a: LandArgs): PreLedger | undefined {
  if (!truthy(a.self_review)) return undefined;
  if (truthy(a.resolves)) {
    const pass = truthy(a.run_id) && runKey(a.run_id) !== undefined ? text(a, "run_id") : undefined;
    const args = [
      "--ref",
      text(a, "ref"),
      "--self",
      ...(pass === undefined ? [] : ["--run-id", pass]),
    ];
    let command = orchCommand(a, "review-round", args, ["repo", "repo_dir", "assets", "ledger"]);
    if (pass === undefined) command += ' --run-id "$SELF_RUN_ID"';
    return action(
      1,
      `implementer pass ${pass ?? "(missing ID)"} cannot record --resolves; record the pass with ${command} and request an independent review`,
    );
  }
  if (truthy(a.from_report))
    return action(
      1,
      "use --from-report for an independent review round; record --self with a pass ID",
    );
  const receipt =
    RECEIPT.split(" ").some((name) => truthy(a[name])) ||
    given(a.rebase_from) ||
    given(a.merge_from) ||
    truthy(optStr(a, "forge_state"));
  if (receipt || truthy(a.base) || truthy(a.head) || truthy(a.delta_from))
    return action(
      1,
      "record --self with a pass ID or record the independent review with its result and evidence",
    );
  return undefined;
}

/** The assets, then the Repo-name and `--repo-dir` checks: the checkout, or a hold. */
function checkout(a: LandArgs, hooks: PreLedgerHooks): PreLedger | string {
  hooks.readAssets();
  if (given(a.repo) && !validRepoName(strip(text(a, "repo"))))
    return action(1, "pass a canonical name with --repo-name and a checkout with --repo-dir");
  if (!given(a.repo_dir)) return hooks.defaultRepoDir();
  const repoDir = expandUser(text(a, "repo_dir"), hooks.home);
  if (hooks.isDir(repoDir)) return repoDir;
  return action(1, "pass a readable repository directory with --repo-dir");
}

/** `_review_round` up to and including its ledger snapshot's admission hold. */
export function preLedger(a: LandArgs, hooks: PreLedgerHooks): PreLedger {
  const held = landHold(a);
  if (held !== undefined) return held;
  if (truthy(a.text_only) && !truthy(a.base) && !truthy(a.head) && !truthy(a.delta_from))
    throw new Defer("the PR text review is not ported");
  const self = selfHold(a);
  if (self !== undefined) return self;
  if (!INSPECTION.some((name) => truthy(a[name])) && runKey(a.run_id ?? "") === undefined)
    return action(
      1,
      `pass --run-id from ${truthy(a.self_review) ? "the self-review pass" : "the independent reviewer run"}`,
    );
  const repoDir = checkout(a, hooks);
  if (typeof repoDir !== "string") return repoDir;
  const skill = hooks.skillHold(repoDir);
  if (skill !== undefined && skill !== "") return action(3, `hold review-round; ${skill}`);
  const repo = hooks.logRepo(repoDir);
  if (repo === undefined || repo === "")
    return action(1, "pass --repo-name with the canonical repository name");
  const admission = hooks.admissionHold(repo);
  if (admission !== undefined && admission !== "") return action(3, admission);
  return { kind: "round", repo, repoDir };
}

/**
 * `_load_selection(core, a) or _review_round(core, a)`'s first half: a copy of `a` with the bound
 * worker run and reviewer, or the action Python prints with rc 1. It changes no argument, so a
 * round that defers later hands Python the command as given; without the reads, `--selection`
 * defers.
 */
export function selectedRound<A extends Args>(
  a: A,
  reads: SelectionReads | undefined,
  root: string,
): A | string {
  if (typeof a.selection !== "string" || a.selection === "") return a;
  if (reads === undefined) throw new Defer("--selection reads the selection receipts");
  const loaded = loadSelection(a, reads(a, root));
  if (loaded === undefined) return a;
  return "action" in loaded
    ? loaded.action
    : { ...a, run_id: loaded.runId, reviewer: loaded.reviewer };
}
