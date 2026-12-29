import { helpText } from "../commands/shared/help.ts";
import { pythonRegex } from "../parity/regex.ts";
import { flagText, parseFlags, type Spec } from "./argv.ts";
import { requireEmptySandbox } from "./sandbox.ts";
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
  "--dispatch": null,
  "--signature": null,
  "--file": null,
  "--base": null,
  "--head": null,
  "--diff-base": null,
  "--issue-body": null,
  "--owner-approved": null,
  "--claim": null,
  "--severity": ["P0", "P1", "P2", "P3"],
  "--rows": null,
  "--issue": null,
  "--target-repo": null,
  "--upstream-issue": null,
  "--now": null,
} as const;

const RETRO_CHECK_SWITCHES: readonly string[] = ["--release", "--full"];

const RETRO_CHECK: Spec = {
  command: "retro-check",
  usageTail: " (scale: --full --help)",
  valued: RETRO_CHECK_VALUED,
  switches: RETRO_CHECK_SWITCHES,
  required: ["--repo"],
  exclusive: [
    ["--dispatch", "--file"],
    ["--rows", "--issue", "--release"],
  ],
  lastWins: [...Object.keys(RETRO_CHECK_VALUED), ...RETRO_CHECK_SWITCHES],
};

/** A repository name `_repo_key` and `_shown` leave unchanged: one short path segment. */
export const PLAIN_REPO = pythonRegex(String.raw`^[A-Za-z0-9][A-Za-z0-9._-]{0,79}\Z`);

/** `_retro_mode_valid` for the flags this port reads, in the oracle's order. */
function checkMode(get: (name: string) => string | undefined, release: boolean): void {
  const dispatch = get("--dispatch");
  if (get("--owner-approved") !== undefined) {
    if (dispatch === undefined) refuse("use --owner-approved with --dispatch ITEM");
    deferNow("owner approval needs the review pointer rules");
  }
  if (
    get("--severity") !== undefined &&
    (get("--file") === undefined || get("--issue") !== undefined || release)
  )
    refuse("use --severity when reserving a new --file GROUP");
  if (get("--head") !== undefined || (get("--base") !== undefined && dispatch === undefined))
    refuse("use --landing-lane for --head and --dispatch or --landing-lane for --base");
  if (get("--target-repo") !== undefined || get("--upstream-issue") !== undefined)
    refuse("use --target-repo and --upstream-issue with --upstream TRACKING-ISSUE");
  if (dispatch === undefined && get("--diff-base") !== undefined)
    refuse("use --dispatch ITEM for --diff-base, --new-path or --deleted-path");
  if (dispatch === undefined && get("--issue-body") !== undefined)
    refuse("use --dispatch ITEM for --paths or --issue-body");
}

/**
 * `orch.py retro-check` in a sandbox without assets, ledger, plans, git or checkout policy:
 * the missing `--repo` usage error, the mode refusals (including `--issue-body`), `--full`,
 * `--now`, repeated flags (`lastWins`), and the empty-ledger report. Reservations, dispatches,
 * landing lanes, upstream filing and every real ledger defer.
 */
export function runRetroCheck(argv: readonly string[], env: RetroEnv): RetroCommandResult {
  const help = helpText("retro-check", argv, env.env);
  if (help !== undefined) return { status: "handled", exitCode: 0, stdout: help, stderr: "" };
  return guarded(() => {
    const flags = parseFlags(RETRO_CHECK, argv);
    const get = (name: string): string | undefined => flagText(flags, name);
    requireEmptySandbox(env);
    const repo = get("--repo") ?? "";
    if (!PLAIN_REPO.test(repo)) return deferNow("repository name needs normalising");
    const release = flags.has("--release");
    checkMode(get, release);
    const [dispatch, file] = [get("--dispatch"), get("--file")];
    if (get("--signature") !== undefined && dispatch === undefined)
      refuse("use --dispatch ITEM with --signature");
    const filing = get("--issue") !== undefined || get("--rows") !== undefined;
    if ((filing || (release && dispatch === undefined)) && file === undefined)
      refuse("use --file GROUP for --rows, --issue, or --release");
    if (dispatch !== undefined || file !== undefined)
      return deferNow("a reservation or dispatch writes the ledger");
    if (get("--claim") !== undefined)
      return refuse("pass the active retro's --claim or start a fresh retro");
    return handled(0, [
      `friction: 0 new row(s) for ${repo} since the first row (no retro logged)`,
      `ok: no retro for ${repo} yet (0 new friction row(s), no P0/P1; a retro starts at 3 or any P0/P1)`,
    ]);
  });
}
