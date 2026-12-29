import { repoKey } from "../commands/landing/identity.ts";
import { reviewPointer } from "../commands/review/reviewed-range.ts";
import { helpText } from "../commands/shared/help.ts";
import { strip } from "../core/yaml.ts";
import { pyPrintable } from "../host/text.ts";
import { pythonRegex } from "../parity/regex.ts";
import { shown } from "../supervision/text.ts";
import { flagText, parseArgs, usageBeforeConfig, type ArgsSpec } from "./argv.ts";
import {
  checkRepoDir,
  requireEmptySandbox,
  requireNoLedgerOverride,
  requireNoPathOverrides,
} from "./sandbox.ts";
import {
  deferNow,
  guarded,
  handled,
  refuse,
  type RetroCommandResult,
  type RetroEnv,
} from "./types.ts";

const RETRO_CHECK_VALUED = {
  "--repo": null,
  "--repo-dir": null,
  "--dispatch": null,
  "--signature": null,
  "--file": null,
  "--base": null,
  "--head": null,
  "--diff-base": null,
  "--new-path": null,
  "--deleted-path": null,
  "--issue-body": null,
  "--owner-approved": null,
  "--claim": null,
  "--severity": ["P0", "P1", "P2", "P3"],
  "--rows": null,
  "--issue": null,
  "--upstream": null,
  "--target-repo": null,
  "--upstream-issue": null,
  "--closed-issue": null,
  "--plans-dir": null,
  "--ledger": null,
  "--assets": null,
  "--now": null,
} as const;

const RETRO_CHECK_REPEAT: readonly string[] = ["--new-path", "--deleted-path", "--closed-issue"];
const RETRO_CHECK_SWITCHES: readonly string[] = ["--release", "--full"];

const RETRO_CHECK: ArgsSpec = {
  command: "retro-check",
  usageTail: " (scale: --full --help)",
  valued: RETRO_CHECK_VALUED,
  switches: RETRO_CHECK_SWITCHES,
  required: ["--repo"],
  exclusive: [
    ["--dispatch", "--file", "--upstream"],
    ["--rows", "--issue", "--release"],
  ],
  repeat: RETRO_CHECK_REPEAT,
  lastWins: [
    ...Object.keys(RETRO_CHECK_VALUED).filter((name) => !RETRO_CHECK_REPEAT.includes(name)),
    ...RETRO_CHECK_SWITCHES,
  ],
};

/** A repository name `_repo_key` and `_shown` leave unchanged: one short path segment. */
export const PLAIN_REPO = pythonRegex(String.raw`^[A-Za-z0-9][A-Za-z0-9._-]{0,79}\Z`);

/** Strip argparse `action="extend", nargs="*"` `--paths` tokens before strict flag parsing. */
function stripPathsOption(argv: readonly string[]): { rest: string[]; hasPaths: boolean } {
  const rest: string[] = [];
  let hasPaths = false;
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i] ?? "";
    // Keep a missing value next to its following option. The shared parser
    // rejects that pair and bare separators before mode validation.
    const needsValue = Object.hasOwn(RETRO_CHECK_VALUED, argv[i - 1] ?? "");
    if (!needsValue && (token === "--paths" || token.startsWith("--paths="))) {
      const values: string[] = [];
      if (token === "--paths") {
        while (i + 1 < argv.length) {
          const next = argv[i + 1] ?? "";
          if (next.startsWith("-")) break;
          values.push(next);
          i++;
        }
      } else values.push(token.slice("--paths=".length));
      if (values.some((value) => strip(value) === "")) deferNow("paths value needs argparse");
      hasPaths = true;
      continue;
    }
    rest.push(token);
  }
  return { rest, hasPaths };
}

const OWNER_APPROVAL_REF_LIMIT = 256;
const OWNER_APPROVAL_PLACEHOLDERS = new Set(["evidence", "evidence-ref"]);

function checkOwnerApproval(approval: string, dispatch: string | undefined): void {
  if (dispatch === undefined) refuse("use --owner-approved with --dispatch ITEM");
  if (OWNER_APPROVAL_PLACEHOLDERS.has(approval.toLowerCase()))
    refuse(
      "replace the --owner-approved placeholder with the owner's approval reference " +
        "(a result label or HTTP(S) URL)",
    );
  if (
    approval.length > OWNER_APPROVAL_REF_LIMIT ||
    !pyPrintable(approval) ||
    !reviewPointer(approval)
  )
    refuse(
      "pass --owner-approved with a result label or HTTP(S) URL without credentials, query or fragment " +
        `(at most ${OWNER_APPROVAL_REF_LIMIT} characters)`,
    );
}

function checkUpstream(
  get: (name: string) => string | undefined,
  release: boolean,
  hasPaths: boolean,
): string | undefined {
  const upstream = get("--upstream");
  if (upstream !== undefined) {
    if (
      hasPaths ||
      get("--issue") !== undefined ||
      get("--rows") !== undefined ||
      release ||
      get("--claim") === undefined
    )
      refuse("use --upstream TRACKING-ISSUE with --target-repo OWNER/REPO and the active --claim");
  } else if (get("--target-repo") !== undefined || get("--upstream-issue") !== undefined) {
    refuse("use --target-repo and --upstream-issue with --upstream TRACKING-ISSUE");
  }
  return upstream;
}

/** `_retro_mode_valid` for the flags this port reads, in the oracle's order. */
function checkMode(
  get: (name: string) => string | undefined,
  release: boolean,
  extra: { hasNewPath: boolean; hasDeletedPath: boolean; hasPaths: boolean },
): void {
  const dispatch = get("--dispatch");
  const approval = get("--owner-approved");
  if (approval !== undefined) checkOwnerApproval(approval, dispatch);
  if (
    get("--severity") !== undefined &&
    (get("--file") === undefined || get("--issue") !== undefined || release)
  )
    refuse("use --severity when reserving a new --file GROUP");
  if (get("--head") !== undefined || (get("--base") !== undefined && dispatch === undefined))
    refuse("use --landing-lane for --head and --dispatch or --landing-lane for --base");
  const upstream = checkUpstream(get, release, extra.hasPaths);
  if (
    dispatch === undefined &&
    (get("--diff-base") !== undefined || extra.hasDeletedPath || extra.hasNewPath)
  )
    refuse("use --dispatch ITEM for --diff-base, --new-path or --deleted-path");
  if (
    dispatch === undefined &&
    upstream === undefined &&
    (extra.hasPaths || get("--issue-body") !== undefined)
  )
    refuse("use --dispatch ITEM for --paths or --issue-body");
}

function checkLedgerMode(get: (name: string) => string | undefined, release: boolean): void {
  const [dispatch, file] = [get("--dispatch"), get("--file")];
  if (get("--signature") !== undefined && dispatch === undefined)
    refuse("use --dispatch ITEM with --signature");
  const filing = get("--issue") !== undefined || get("--rows") !== undefined;
  if ((filing || (release && dispatch === undefined)) && file === undefined)
    refuse("use --file GROUP for --rows, --issue, or --release");
  if (get("--upstream") !== undefined) deferNow("upstream routing writes the ledger");
  if (dispatch !== undefined || file !== undefined)
    deferNow("a reservation or dispatch writes the ledger");
}

/**
 * `orch.py retro-check` in a sandbox without assets, ledger, plans, git or checkout policy:
 * the missing `--repo` usage error, the mode refusals (including `--paths`, `--new-path`,
 * `--deleted-path`, `--issue-body`), `--closed-issue`, `--repo-dir` (empty directory or missing
 * refusal), `--assets`, `--ledger`, `--plans-dir`, `--full`, `--now`, repeated flags (`lastWins`),
 * and the empty-ledger report. Reservations, dispatches, landing lanes, upstream filing and every
 * real ledger defer.
 */
export function runRetroCheck(argv: readonly string[], env: RetroEnv): RetroCommandResult {
  const help = helpText("retro-check", argv, env.env);
  if (help !== undefined) return { status: "handled", exitCode: 0, stdout: help, stderr: "" };
  const pre = usageBeforeConfig(
    "retro-check",
    argv,
    env.env ?? {},
    env.cwd,
    env.assetsPath,
    undefined,
    true,
  );
  if (pre !== undefined) return pre;
  return guarded(() => {
    const { rest, hasPaths } = stripPathsOption(argv);
    const { flags, repeated } = parseArgs(RETRO_CHECK, rest);
    const get = (name: string): string | undefined => flagText(flags, name);
    requireEmptySandbox(env);
    requireNoPathOverrides(env.cwd, get("--assets"), get("--plans-dir"));
    const ledger = get("--ledger");
    if (ledger !== undefined) requireNoLedgerOverride(env.cwd, ledger);
    const repo = shown(repoKey(get("--repo") ?? ""), 80);
    const release = flags.has("--release");
    checkMode(get, release, {
      hasNewPath: (repeated.get("--new-path")?.length ?? 0) > 0,
      hasDeletedPath: (repeated.get("--deleted-path")?.length ?? 0) > 0,
      hasPaths,
    });
    const repoDir = get("--repo-dir");
    if (repoDir !== undefined && checkRepoDir(env.cwd, repoDir) === "missing")
      refuse("pass an existing checkout with --repo-dir");
    checkLedgerMode(get, release);
    if (get("--claim") !== undefined)
      return refuse("pass the active retro's --claim or start a fresh retro");
    return handled(0, [
      `friction: 0 new row(s) for ${repo} since the first row (no retro logged)`,
      `ok: no retro for ${repo} yet (0 new friction row(s), no P0/P1; a retro starts at 3 or any P0/P1)`,
    ]);
  });
}
