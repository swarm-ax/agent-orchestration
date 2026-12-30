// Read-only review-chain planning helpers (`orch_review_plan.py`).
import { shellQuote } from "../../commands-dispatch/pycompat.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { policyAtCommit, reviewCommit, type Git } from "../review/entry.ts";
import type { Entry } from "../review/ledger-read.ts";
import { Defer } from "../review/report-text.ts";
import { landCheckCommand, optStr, orchCommand, withoutPython, type LandArgs } from "./command.ts";
import type { LandingPolicy } from "./entry.ts";
import { forgeRef, parseForgeItem, type ForgeItem } from "./forge-item.ts";
import { checkoutForgeRemotes } from "./forge/entry.ts";
import { aliasRepo } from "./identity.ts";

const SHORT_PR = pythonRegex(String.raw`\A[Pp][Rr]-([1-9][0-9]*)\Z`);

/** `orch_gate_projection.project_plan`: the next action only. */
export function planAction(
  steps: readonly string[],
  ready: readonly unknown[] | null,
  approved: boolean,
): "plan" | "recover" | "verify" {
  if (steps.length === 0 && ready === null) return "recover";
  if (steps.length > 0 || ready?.length === 0) return "plan";
  return approved ? "verify" : "recover";
}

/** `orch_review_plan._verify_command`. */
export function verifyCommand(
  replay: LandArgs,
  repoDir: string,
  receiptMode: boolean,
  reviewSteps: readonly string[] = [],
): string {
  const newHead = !receiptMode && reviewSteps.some((s) => s.includes(' --head "$REVIEW_HEAD"'));
  const omit = newHead ? ["repo", "head"] : ["repo"];
  const command = landCheckCommand(replay, ["--repo", repoDir], omit);
  return newHead ? `${command} --head "$REVIEW_HEAD"` : command;
}

/** `orch_review_plan._canonical_preflight`. */
export function canonicalPreflight(replay: LandArgs, repoDir: string, item: ForgeItem): string {
  const ref = forgeRef(item);
  const source = item.repo.startsWith("github.com/") ? ["--adapter", "github"] : [];
  const command = landCheckCommand(
    replay,
    ["--plan", "--repo", repoDir, "--ref", ref, "--target", ref, ...source],
    ["repo", "ref", "base", "head", "now"],
  );
  const withState = source.length > 0 ? command : `${command} --forge-state "$FORGE_STATE"`;
  return `${withState} --write-receipt "$LANDING_RECEIPT"`;
}

/** `orch_review_plan._steps`. */
export function renderSteps(commands: readonly string[], emit: (line: string) => void): void {
  emit("review plan:");
  commands.forEach((command, index) => emit(`${index + 1}. ${command}`));
}

/** Exact `_review_fix_command` formatting for a committed `--base..--head` range. */
export function planReviewFix(
  a: LandArgs,
  repoDir: string,
  repo: string | null,
  ref: string,
  base: string,
  head: string,
): string {
  const args = [
    "--repo-dir",
    repoDir,
    ...(repo !== null && repo !== "" ? ["--repo", repo] : []),
    "--ref",
    ref,
    "--base",
    base,
    "--head",
    head,
  ];
  return (
    orchCommand(a, "review-round", args, ["assets", "catalog", "ledger"]) +
    ' --from-report "$REVIEW_REPORT_FILE" --run-id "$REVIEW_RUN_ID"' +
    ' --evidence "$REVIEW_EVIDENCE" --reviewer "$REVIEWER" --implementer "$IMPLEMENTER"'
  );
}

/** `orch_review_plan._checkout_range`. */
export function checkoutRange(a: LandArgs, git: Git): readonly [string, string] | null {
  const base = reviewCommit(git, optStr(a, "base"));
  const head = reviewCommit(git, optStr(a, "head") ?? "HEAD");
  return base !== undefined && head !== undefined ? [base, head] : null;
}

/** `core._checkout_has_forge_repo` using the checkout's configured remotes. */
export function checkoutHasForgeRepo(git: Git, repo: string): boolean {
  const remote = git(["remote"]);
  if (remote.code !== 0) return false;
  const names = remote.text.replaceAll("\r\n", "\n").split("\n").filter(Boolean);
  return checkoutForgeRemotes(git, repo, names).length > 0;
}

/** `orch_review_plan._stale_update`. */
export function staleUpdate(
  replay: LandArgs,
  repoDir: string,
  target: readonly [string, string],
  tip: string | null,
  queue: boolean,
  receiptMode: boolean,
  git: Git,
): readonly string[] | null {
  if (tip === null || tip === "") return null;
  if (git(["merge-base", "--is-ancestor", tip, target[1]]).code !== 1) return null;
  if (queue) return null;
  const loaded = policyAtCommit(repoDir, tip, git);
  if (loaded.errors.length > 0 || loaded.fields.has("Merged-result check")) return null;
  if (loaded.invalidFields.size > 0) throw new Defer("land-check --plan stale policy");
  if (reviewCommit(git, "HEAD") !== target[1]) return null;
  const prefix = ["git", "-C", repoDir];
  const check = [...prefix, "rev-parse", "HEAD"].map(shellQuote).join(" ");
  const merge = [...prefix, "merge", "--no-edit", "--no-ff", tip].map(shellQuote).join(" ");
  const omit = receiptMode ? ["repo"] : ["repo", "base", "head"];
  const after = landCheckCommand(replay, ["--plan", "--repo", repoDir], omit);
  const steps = [`test "$(${check})" = ${target[1]} && ${merge}`];
  if (receiptMode) steps.push([...prefix, "push"].map(shellQuote).join(" "));
  steps.push(after);
  return steps;
}

/** Whether any ledger row carries the repository name the checkout resolves to. */
export function hasRepoRows(entries: readonly Entry[], policy: LandingPolicy): boolean {
  return entries.some(([, row]) => aliasRepo(row.get("repo"), policy.aliases) === policy.repo);
}

/**
 * True when any matching review row has a staged candidate. Python reads the last first-seen round,
 * so an amended earlier run can hide it from a last-row scan.
 */
export function hasPendingCandidate(
  entries: readonly Entry[],
  policy: LandingPolicy,
  refKey: (ref: unknown) => unknown,
): boolean {
  const ref = refKey(policy.ref);
  return entries.some(([, row]) => {
    const sha = row.get("candidate_sha256");
    const repo = aliasRepo(row.get("repo"), policy.aliases);
    return (
      row.get("event") === "review-round" &&
      typeof sha === "string" &&
      sha !== "" &&
      repo !== null &&
      (repo === policy.repo || policy.trustedNames.has(repo)) &&
      refKey(row.get("ref")) === ref
    );
  });
}

/** Whether `ref` is another label of the requested item. */
function sameItem(ref: string, parsed: ForgeItem | undefined, short: string, git: Git): boolean {
  const alternate = parseForgeItem(ref);
  if (parsed)
    return (
      (alternate?.repo === parsed.repo && alternate.itemId === parsed.itemId) ||
      ref.toUpperCase() === `PR-${parsed.itemId}`
    );
  return alternate?.itemId === short && checkoutHasForgeRepo(git, alternate.repo);
}

/** Without Python the correction flow is retired, so `alternateRef` passes over its rows. */
function deferCorrection(event: unknown): void {
  if (event === "identity-correction" && !withoutPython())
    throw new Defer("land-check --plan alternate ref");
}

/** `orch_review_plan._alternate_ref`: split labels for display only. */
export function alternateRef(
  a: LandArgs,
  item: ForgeItem | null,
  policy: LandingPolicy,
  target: readonly [string, string],
  entries: readonly Entry[],
  git: Git,
): string | null {
  const rawRef = optStr(a, "ref") ?? "";
  const parsed = item ?? parseForgeItem(rawRef);
  const short = SHORT_PR.exec(rawRef)?.[1] ?? "";
  if (!parsed && short === "") return null;
  const candidates = new Set<string>();
  for (const [, row] of entries) {
    deferCorrection(row.get("event"));
    const clean = row.get("event") === "review-round" && row.get("dirty") === false;
    if (!clean || row.get("base") !== target[0] || row.get("head") !== target[1]) continue;
    const repo = aliasRepo(row.get("repo"), policy.aliases);
    const ref = row.get("ref");
    if (repo === null || !policy.trustedNames.has(repo)) continue;
    if (typeof ref === "string" && ref !== policy.ref && sameItem(ref, parsed, short, git))
      candidates.add(ref);
  }
  return candidates.size === 1 ? ([...candidates][0] ?? null) : null;
}
