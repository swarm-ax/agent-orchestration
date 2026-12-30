import { realpathSync } from "node:fs";

import { aliasRepo, validRepoName, type Aliases } from "../commands/landing/identity.ts";
import type { Where } from "../commands/ledger/log-repo.ts";
import { repoNameLog } from "../commands/review/checkout-identity.ts";
import { policyAtCommit } from "../commands/review/policy-at-commit.ts";
import { runGit, spawnTextExec } from "../core/entry.ts";
import { pythonRegex } from "../parity/regex.ts";
import { watchDispatchGit, type ReadJournal } from "./dispatch-ledger.ts";
import { deferNow } from "./result.ts";
import { sameIdentity, unverified } from "./verdict-subject.ts";

export { isBareNumberRow } from "./bare-number.ts";

const NUMBER = pythonRegex(String.raw`^#?([1-9][0-9]*)\Z`);
const OID = pythonRegex(String.raw`^[0-9a-f]{40}(?:[0-9a-f]{24})?\Z`);
const WHITESPACE = pythonRegex(String.raw`\s+`);
const INCONCLUSIVE = "repository name history needs Python";

// The shadow scope reads every event. Only these fields can be ignored across projects:
// no checkout, commit, parent, linked issue, reservation, or correction evidence.
const FIELDS = new Set([
  "event",
  "ts",
  "repo",
  "ref",
  "ref_identity",
  "run_id",
  "role",
  "complexity",
  "risk",
  "round",
  "result",
  "decision",
]);
const EVENTS = new Set([
  "select",
  "select-receipt",
  "select-floor",
  "dispatch-check",
  "review-round",
  "review-cap",
  "implementation",
  "self-review",
  "merge-review-chain",
  "complete",
  "escalate",
  "failure",
  "friction",
  "filing",
  "report",
  "revert",
  "scope",
  "plan",
  "board-nudge",
  "stalled-tick",
  "runtime-evidence",
  "handback-receipt",
]);

type Row = Readonly<Record<string, unknown>>;

function plainItem(row: Row, receipt: Row): boolean {
  if (typeof row.event !== "string" || !EVENTS.has(row.event)) return false;
  if (Object.keys(row).some((field) => !FIELDS.has(field))) return false;
  if (
    row.run_id !== undefined &&
    (typeof row.run_id !== "string" || row.run_id.includes("%") || row.run_id === receipt.run_id)
  )
    return false;
  // The worker cap reader can emit an advisory even when dispatch excludes the round.
  if (
    receipt.role !== "orchestrator" &&
    (row.event === "review-round" || row.event === "review-cap")
  )
    return false;
  const number = typeof row.ref === "string" ? NUMBER.exec(row.ref)?.[1] : undefined;
  return (
    number !== undefined &&
    (row.ref_identity === undefined || sameIdentity(row.ref_identity, unverified(number)))
  );
}

function repoHistory(where: Where, journal: ReadJournal, aliases: Aliases): Set<string> {
  watchDispatchGit(journal, where.cwd, where.cwd, where.env, true);
  const env = { ...where.env, GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "" };
  const git = (args: readonly string[]) =>
    runGit(spawnTextExec, ["--no-replace-objects", ...args], { cwd: where.cwd, env });
  // Git log -G can run textconv. Leave such repositories to Python.
  if (git(["config", "--get-regexp", "^diff\\..*\\.textconv$"]).code !== 1) deferNow(INCONCLUSIVE);
  const head = git(["rev-parse", "--verify", "HEAD"]);
  const tip = head.stdout.trimEnd();
  const names = new Set<string>();
  if (head.code !== 0) {
    const symbolic = git(["symbolic-ref", "-q", "HEAD"]);
    if (symbolic.code === 0 && git(["show-ref", "--exists", symbolic.stdout.trimEnd()]).code === 2)
      return names;
    deferNow(INCONCLUSIVE);
  }
  const log = repoNameLog(git, [tip]);
  const commits = new Set([tip, ...log.stdout.split(WHITESPACE).filter(Boolean)]);
  if (log.code !== 0 || log.stderr !== "" || [...commits].some((oid) => !OID.test(oid)))
    deferNow(INCONCLUSIVE);
  for (const commit of commits) {
    const policy = policyAtCommit(where.cwd, commit, git);
    if (policy.errors.length > 0) deferNow(INCONCLUSIVE);
    const name = policy.fields.get("Repo-name");
    if (name !== undefined) {
      names.add(name);
      names.add(aliasRepo(name, aliases) ?? name);
    }
  }
  return names;
}

export function sameCheckoutPath(left: string, right: string): boolean {
  return realpathSync.native(left) === realpathSync.native(right);
}

/** Rule outside_no_locality for numeric rows without other locality witnesses. */
export function foreignShorthand(
  receipt: Row,
  aliases: Aliases,
  where: Where,
  journal: ReadJournal | undefined,
): (row: Row) => boolean {
  let names: Set<string> | undefined;
  const folded = (name: unknown) => aliasRepo(name, aliases)?.toLowerCase();
  return (row) => {
    if (!plainItem(row, receipt) || journal === undefined) return false;
    if (typeof row.repo !== "string" || !validRepoName(row.repo)) return false;
    const project = folded(row.repo);
    if (project === folded(receipt.repo)) return false;
    try {
      names ??= repoHistory(where, journal, aliases);
    } catch {
      deferNow(INCONCLUSIVE);
    }
    return ![...names].some((name) => name.toLowerCase() === project);
  };
}
