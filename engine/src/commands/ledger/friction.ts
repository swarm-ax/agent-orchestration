import { text, type Flags } from "../../commands-ledger/argv.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { deferNow, handled, type CommandResult } from "../shared/result.ts";
import { portedRef, refIdentity } from "./attempt.ts";
import {
  ledgerAt,
  ledgerBeside,
  requireSafeWriteLock,
  safeAttemptTarget,
  sealParts,
  logStamp,
  SKIP_NOTE,
  SKIP_REASON,
  unlocatedNow,
  writeWithHost,
  type LedgerMutationEnv,
} from "./common.ts";
import { cleanLabel, fetchedRepositories, forgeIdentity, type ForgeRef } from "./forge-ref.ts";
import { categoryRefusal, classify, runField } from "./friction-values.ts";
import { logAssets, namedLedger, type LogAssets } from "./log-assets.ts";
import {
  explicitRepo,
  logCheckoutRepo,
  logNoteRepo,
  type LogCheckout,
  type Where,
} from "./log-repo.ts";
import { cleanNote, rowLine, shownRepo } from "./note.ts";

const ISSUE_REPO = String.raw`[a-z0-9][a-z0-9-]*/[a-z0-9_.-]+`;
const ISSUE_NUMBER = String.raw`[1-9][0-9]{0,9}`;
const ISSUE = pythonRegex(String.raw`^(${ISSUE_REPO})?#(${ISSUE_NUMBER})\Z`);
const ISSUE_URL = pythonRegex(
  String.raw`^https://(?:redirect\.)?github\.com/(${ISSUE_REPO})/issues/(${ISSUE_NUMBER})/?\Z`,
);
export const isIssueUrl = (raw: string): boolean => ISSUE_URL.test(raw.trim().toLowerCase());
const COMPONENT = pythonRegex(String.raw`^(?:project|skill:[a-z0-9][a-z0-9._-]{0,79})\Z`);
const SHA = pythonRegex(String.raw`^[0-9a-fA-F]{7,64}\Z`);
const NOTE_FLAGS = "--event --ref --note --repo --repo-dir --now --surface --assets --ledger";
const FRICTION_FLAGS = new Set(
  [
    NOTE_FLAGS,
    "--category --severity --issue --unlinked --run-id --component",
    // Argparse accepts this metadata; Python's note event never uses it.
    "--complexity --risk --provider --model --effort --reviewer --outcome --role",
    "--findings --unflagged --failure-class --rubric --service-tier --effective --requested",
    "--surface-rule --catalog --ui --provisional --handback",
  ]
    .join(" ")
    .split(" "),
);
const REVERT_FLAGS = new Set(`${NOTE_FLAGS} --pr-head --revert-sha`.split(" "));
/**
 * Appends one row beside the assets file, under the same checks as an attempt row. False when
 * the call names no ledger location for its `--now`, so nothing is recorded.
 */
function append(
  flags: Flags,
  env: LedgerMutationEnv,
  assets: LogAssets,
  plain: boolean,
  row: (ts: string) => Record<string, unknown>,
  ledger?: string,
  safe?: LogCheckout,
): boolean {
  const ts = logStamp(flags, env);
  const target = ledger === undefined ? ledgerBeside(assets, plain) : ledgerAt(assets, ledger);
  requireSafeWriteLock(target);
  if (safe !== undefined) safeAttemptTarget(target, safe);
  if (unlocatedNow(flags, env.env)) return false;
  const seal = sealParts(env);
  writeWithHost(
    target,
    (host) =>
      rowLine({
        ...row(ts),
        host_id: host,
        idempotency_key: seal.key,
        skill_version: seal.version,
      }),
    env,
  );
  return true;
}

const REDACTED =
  "note: --note redacted to one line without paths, secrets, or prompt text; write a one-line summary";

const UNKNOWN_REPO =
  "note: set Repo-name or pass --repo with the canonical repo name for future rows";

/** `issue_ref` for the printable ASCII accepted by the log parser. */
function issueOf(raw: string): string | undefined {
  const value = raw.trim().toLowerCase();
  const match = ISSUE.exec(value) ?? ISSUE_URL.exec(value);
  if (match === null) return undefined;
  const [, repo = "", number = ""] = match;
  const project = repo.split("/")[1];
  if (project === "." || project === ".." || Number(number) >= 2 ** 31) return undefined;
  return `${repo}#${number}`;
}

function noteRepo(
  flags: Flags,
  checkout: Where | undefined,
  assets: LogAssets,
): { repo: string; unknown: boolean; fallback: boolean } {
  const named = text(flags, "--repo");
  if (named !== "")
    return { repo: explicitRepo(named, assets.aliases), unknown: false, fallback: false };
  const derived =
    checkout === undefined
      ? { repo: undefined, fallback: false }
      : flags.has("--repo-dir")
        ? { repo: logCheckoutRepo(checkout, assets.aliases), fallback: false }
        : logNoteRepo(checkout, assets.aliases);
  return {
    repo: derived.repo ?? "unknown",
    unknown: derived.repo === undefined,
    fallback: derived.fallback,
  };
}

/**
 * `log --event friction`: the note is cleaned and the issue link is stored in canonical form.
 * The caller already checked parsing and event-specific flags. Attempt metadata is ignored.
 */
export function logFriction(
  flags: Flags,
  env: LedgerMutationEnv,
  checkout: LogCheckout | undefined,
  forge?: ForgeRef,
): CommandResult {
  if ([...flags.keys()].some((name) => !FRICTION_FLAGS.has(name)))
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
  const component = flags.has("--component") ? text(flags, "--component") : "project";
  if (!COMPONENT.test(component)) deferNow("component is refused by Python");
  const ledger = namedLedger(text(flags, "--ledger"), env.cwd);
  const { note, changed } = cleanNote(written);
  const assets = logAssets(env.cwd, env.assetsPath, env.env, true, true);
  const { repo, unknown, fallback } = noteRepo(flags, checkout?.root, assets);
  const refused = categoryRefusal(flags);
  if (refused !== undefined) {
    // Python reads `--now` before it refuses.
    logStamp(flags, env);
    return unknown && refused.status === "handled"
      ? handled(refused.exitCode, [UNKNOWN_REPO, refused.stdout.slice(0, -1)], refused.stderr)
      : refused;
  }
  const { category, severity, notes } = classify(flags, env, assets, checkout?.root, repo);
  if (unknown) notes.unshift(UNKNOWN_REPO);
  const plain = flags.has("--repo") && notes.length === 0;
  if (changed) notes.push(REDACTED);
  const issue = issueOf(text(flags, "--issue"));
  if (flags.has("--issue") && issue === undefined) {
    logStamp(flags, env);
    return handled(1, [
      ...notes,
      "action: pass #N, owner/repo#N or an issue URL with log --event friction --issue",
    ]);
  }
  const typed = text(flags, "--ref");
  const ref = cleanLabel(typed);
  // Read before the ledger, so a remote the port cannot read defers with nothing written.
  const identity =
    forge === undefined
      ? refIdentity(repo, typed)
      : forgeIdentity(
          forge,
          checkout === undefined ? new Set() : fetchedRepositories(checkout.input),
          text(flags, "--repo") !== "" && !flags.has("--repo-dir"),
        );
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
    if (issue !== undefined) row.issue = issue;
    else if (flags.has("--unlinked")) row.unlinked = true;
    Object.assign(row, runField(flags));
    // The skill's own friction is telemetry: Python derives no item identity for it.
    if (component !== "skill:agent-orchestration") row.ref_identity = identity;
    return row;
  };
  const wrote = append(flags, env, assets, plain, build, ledger, fallback ? checkout : undefined);
  const outcome = wrote
    ? `ok: logged friction for ${shownRepo(repo)}`
    : `ok: skipped friction write with ${SKIP_REASON}`;
  return handled(0, [...notes, outcome]);
}

/** `log --event revert --ref X`: a note event; the caller refused a missing `--ref` earlier. */
export function logRevert(
  flags: Flags,
  env: LedgerMutationEnv,
  checkout: LogCheckout,
  forge?: ForgeRef,
): CommandResult {
  if ([...flags.keys()].some((name) => !REVERT_FLAGS.has(name)))
    deferNow("revert flag needs Python");
  const ref = text(flags, "--ref");
  if (ref.trim() === "") deferNow("revert without a ref");
  const shas: Record<string, string> = {};
  for (const key of ["pr_head", "revert_sha"]) {
    const value = text(flags, `--${key.replace("_", "-")}`);
    if (value !== "") shas[key] = SHA.test(value) ? value.toLowerCase() : deferNow("commit SHA");
  }
  const { note, changed } = cleanNote(text(flags, "--note"));
  const assets = logAssets(env.cwd, env.assetsPath, env.env, true, true);
  const { repo, unknown, fallback } = noteRepo(flags, checkout.root, assets);
  const ledger = namedLedger(text(flags, "--ledger"), env.cwd);
  const identity =
    forge === undefined
      ? refIdentity(repo, ref)
      : forgeIdentity(
          forge,
          fetchedRepositories(checkout.input),
          text(flags, "--repo") !== "" && !flags.has("--repo-dir"),
        );
  const wrote = append(
    flags,
    env,
    assets,
    false,
    (ts) => ({
      ts,
      event: "revert",
      repo,
      ref: portedRef(ref) ? ref : cleanLabel(ref),
      ...shas,
      ...(flags.has("--note") ? { note } : {}),
      ref_identity: identity,
    }),
    ledger,
    portedRef(ref) && !fallback ? undefined : checkout,
  );
  return handled(0, [
    ...(unknown ? [UNKNOWN_REPO] : []),
    ...(changed ? [REDACTED] : []),
    ...(wrote
      ? [`ok: logged revert for ${shownRepo(repo)}`]
      : [SKIP_NOTE, "ok: skipped revert write"]),
  ]);
}
