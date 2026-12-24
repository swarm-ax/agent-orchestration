import { text, type Flags } from "../../commands-ledger/argv.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { deferNow, handled, type CommandResult } from "../shared/result.ts";
import { runKey } from "../shared/run-id.ts";
import { refIdentity, safeNote } from "./attempt.ts";
import {
  ledgerAt,
  ledgerBeside,
  sealed,
  stampOf,
  write,
  type LedgerMutationEnv,
} from "./common.ts";
import { cleanLabel, fetchedRepositories, forgeIdentity, type ForgeRef } from "./forge-ref.ts";
import { frictionDefault, logAssets, namedLedger, type LogAssets } from "./log-assets.ts";
import { checkoutPolicy, repoOf } from "./log-repo.ts";
import { cleanNote, rowLine } from "./note.ts";

const ISSUE = pythonRegex(String.raw`^#[1-9][0-9]{0,8}\Z`);
const COMPONENT = pythonRegex(String.raw`^(?:project|skill:[a-z0-9][a-z0-9._-]{0,79})\Z`);
const SHA = pythonRegex(String.raw`^[0-9a-fA-F]{7,64}\Z`);
/** The only flags each non-attempt event takes here; every other flag defers. */
const COMMON = ["--event", "--ref", "--note", "--repo", "--now", "--surface"];
const ALLOWED = {
  friction: new Set([
    ...COMMON,
    "--category",
    "--severity",
    "--issue",
    "--unlinked",
    "--run-id",
    "--component",
    "--ledger",
  ]),
  revert: new Set([...COMMON, "--pr-head", "--revert-sha"]),
};
const SEVERITIES = ["P0", "P1", "P2", "P3"];

/** Appends one row beside the assets file, under the same checks as an attempt row. */
function append(
  flags: Flags,
  env: LedgerMutationEnv,
  assets: LogAssets,
  plain: boolean,
  row: (ts: string) => Record<string, unknown>,
  ledger?: string,
): void {
  const ts = stampOf(flags, env);
  const target = ledger === undefined ? ledgerBeside(assets, plain) : ledgerAt(assets, ledger);
  write(target, rowLine({ ...row(ts), ...sealed(env) }), env);
}

const REDACTED =
  "note: --note redacted to one line without paths, secrets, or prompt text; write a one-line summary";

/** The category and severity of a friction row, and the note Python prints when it picked one. */
function classify(
  flags: Flags,
  env: LedgerMutationEnv,
  assets: LogAssets,
  categories: readonly string[],
): { category: string; severity: string; notes: string[] } {
  const defaults: string[] = [];
  const pick = (key: "category" | "severity", choices: readonly string[]): string => {
    const given = text(flags, `--${key}`);
    if (given !== "") return given;
    const chosen = frictionDefault(assets.assets, key, choices);
    defaults.push(`--${key} ${chosen}`);
    return chosen;
  };
  const category = pick("category", categories);
  const severity = pick("severity", SEVERITIES);
  if (defaults.length === 0) return { category, severity, notes: [] };
  const policy = checkoutPolicy(env);
  if (policy.fields.has("Ledger") || policy.invalidFields.has("Ledger"))
    deferNow("friction defaults come from policy");
  const note = `note: used friction defaults for missing or invalid flags: ${defaults.join(", ")}`;
  return { category, severity, notes: [note] };
}

/**
 * `log --event friction`: the note is stored as `_clean_note` leaves it and `--issue` is `#N`.
 * The `--ref` was already checked by the caller.
 */
export function logFriction(
  flags: Flags,
  env: LedgerMutationEnv,
  categories: readonly string[],
  forge?: ForgeRef,
): CommandResult {
  if ([...flags.keys()].some((name) => !ALLOWED.friction.has(name)))
    deferNow("friction flag needs Python");
  const missing = ["--ref", "--note"].filter((name) => text(flags, name).trim() === "");
  if (missing.length > 0) {
    const list = missing.join(", ");
    return handled(1, [
      `error: friction requires ${list}`,
      `action: rerun log --event friction with ${list}`,
    ]);
  }
  const written = text(flags, "--note");
  const issue = text(flags, "--issue");
  if (issue !== "" && !ISSUE.test(issue)) deferNow("friction needs the issue rules");
  const component = flags.has("--component") ? text(flags, "--component") : "project";
  if (!COMPONENT.test(component)) deferNow("component is refused by Python");
  const ledger = namedLedger(text(flags, "--ledger"), env.cwd);
  const { note, changed } = cleanNote(written);
  const assets = logAssets(env.cwd, env.assetsPath, env.env, true);
  const repo = repoOf(text(flags, "--repo"), env, assets.repoKey);
  const { category, severity, notes } = classify(flags, env, assets, categories);
  const given = text(flags, "--ref");
  const ref = forge === undefined ? given : cleanLabel(given);
  // Read before the ledger, so a remote the port cannot read defers with nothing written.
  const identity =
    forge === undefined
      ? refIdentity(repo, given)
      : forgeIdentity(forge, fetchedRepositories(env), text(flags, "--repo") !== "");
  const plain = flags.has("--repo") && notes.length === 0;
  if (changed) notes.push(REDACTED);
  const build = (ts: string): Record<string, unknown> => {
    const row: Record<string, unknown> = {
      ts,
      event: "friction",
      repo,
      component,
      ref,
      category,
      severity,
      note,
    };
    if (issue !== "") row.issue = issue;
    else if (flags.has("--unlinked")) row.unlinked = true;
    // `_runs.key` keeps the raw spelling of a valid turn id; Python drops any other silently.
    const run = runKey(text(flags, "--run-id"));
    if (run !== undefined) row.run_id = run;
    // The skill's own friction is telemetry: Python derives no item identity for it.
    if (component !== "skill:agent-orchestration") row.ref_identity = identity;
    return row;
  };
  append(flags, env, assets, plain, build, ledger);
  return handled(0, [...notes, `ok: logged friction for ${repo}`]);
}

/** `log --event revert --ref X`: a note event; the caller refused a missing `--ref` earlier. */
export function logRevert(flags: Flags, env: LedgerMutationEnv): CommandResult {
  if ([...flags.keys()].some((name) => !ALLOWED.revert.has(name)))
    deferNow("revert flag needs Python");
  const ref = text(flags, "--ref");
  if (ref.trim() === "") deferNow("revert without a ref");
  const shas: Record<string, string> = {};
  for (const key of ["pr_head", "revert_sha"]) {
    const value = text(flags, `--${key.replace("_", "-")}`);
    if (value !== "") shas[key] = SHA.test(value) ? value.toLowerCase() : deferNow("commit SHA");
  }
  const note = text(flags, "--note");
  if (flags.has("--note") && !safeNote(note)) deferNow("note needs the redaction rules");
  const assets = logAssets(env.cwd, env.assetsPath, env.env, true);
  const repo = repoOf(text(flags, "--repo"), env, assets.repoKey);
  append(flags, env, assets, false, (ts) => ({
    ts,
    event: "revert",
    repo,
    ref,
    ...shas,
    ...(flags.has("--note") ? { note } : {}),
    ref_identity: refIdentity(repo, ref),
  }));
  return handled(0, [`ok: logged revert for ${repo}`]);
}
