import { dirname, join } from "node:path";

import { text, type Flags } from "../../commands-ledger/argv.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { deferNow, handled, type CommandResult } from "../shared/result.ts";
import { localIdentity, safeNote } from "./attempt.ts";
import { assetsBeside, REPO, sealed, stampOf, write, type LedgerMutationEnv } from "./common.ts";
import { ledgerPath } from "./store.ts";

const ISSUE = pythonRegex(String.raw`^#[1-9][0-9]{0,8}\Z`);
/** The only flags `log --event friction` takes; every other flag defers. */
const ALLOWED = new Set(
  [
    "--event",
    "--ref",
    "--note",
    "--repo",
    "--category",
    "--severity",
    "--issue",
    "--unlinked",
  ].concat(["--now", "--surface"]),
);

/**
 * `log --event friction`: the category and severity must be named (the defaults come from the
 * repository policy), the note must be one `_clean_note` leaves alone, and `--issue` is `#N`.
 * The `--ref` was already checked by the caller.
 */
export function logFriction(flags: Flags, env: LedgerMutationEnv): CommandResult {
  if ([...flags.keys()].some((name) => !ALLOWED.has(name))) deferNow("friction flag needs Python");
  const missing = ["--ref", "--note"].filter((name) => text(flags, name).trim() === "");
  if (missing.length > 0) {
    const list = missing.join(", ");
    return handled(1, [
      `error: friction requires ${list}`,
      `action: rerun log --event friction with ${list}`,
    ]);
  }
  const repo = text(flags, "--repo");
  const note = text(flags, "--note");
  const issue = text(flags, "--issue");
  if (!REPO.test(repo) || !safeNote(note) || (issue !== "" && !ISSUE.test(issue)))
    deferNow("friction needs the derivation, redaction or issue rules");
  if (!flags.has("--category") || !flags.has("--severity"))
    deferNow("friction defaults come from policy");
  const assets = assetsBeside(env);
  const ts = stampOf(flags, env);
  const ledger = join(dirname(assets), "ledger.jsonl");
  const real = ledgerPath(ledger);
  const ref = text(flags, "--ref");
  const row: Record<string, unknown> = {
    ts,
    event: "friction",
    repo,
    component: "project",
    ref,
    category: text(flags, "--category"),
    severity: text(flags, "--severity"),
    note,
  };
  if (issue !== "") row.issue = issue;
  else if (flags.has("--unlinked")) row.unlinked = true;
  row.ref_identity = localIdentity(repo, ref);
  write(real, ledger, JSON.stringify({ ...row, ...sealed(env) }) + "\n", env);
  return handled(0, [`ok: logged friction for ${repo}`]);
}
