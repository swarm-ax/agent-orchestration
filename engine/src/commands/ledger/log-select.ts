// What a `log` complete takes from the select it closes, and what it says about that pairing.
import { refuse } from "../../commands-ledger/types.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { deferNow } from "../shared/result.ts";
import {
  ledgerAt,
  ledgerBeside,
  requireSafeWriteLock,
  stampOf,
  type LedgerMutationEnv,
  type Target,
} from "./common.ts";
import type { ForgeRef } from "./forge-ref.ts";
import { logAssets, namedLedger, type LogAssets } from "./log-assets.ts";
import {
  attemptFor,
  itemOf,
  type Attempt,
  type Item,
  type Keys,
  type Row,
  type Seen,
} from "./log-item.ts";
import { logCheckoutRepo, repoOf, type LogCheckout } from "./log-repo.ts";
import { text, type Flags } from "./log-text.ts";

export const CORE = ["complexity", "risk", "provider", "model", "effort"] as const;
const printable = pythonRegex(String.raw`^[\x20-\x7e]*\Z`);
const MULTIPLIER = pythonRegex(String.raw`"quota_multiplier"\s*:\s*1\s*[,}]`);
const FAST_MULTIPLIER = pythonRegex(String.raw`"quota_multiplier"\s*:\s*2\.5\s*[,}]`);
const fastMultiplier = (value: unknown): boolean =>
  typeof value === "object" &&
  value !== null &&
  !Array.isArray(value) &&
  (value as Record<string, unknown>)["\u0000float"] === 2.5;

/** A row without a selection to anchor it must name every selection flag, or refuses like Python. */
function requireSelection(flags: Flags, event: string, ref: string): void {
  if (event === "complete" && ref !== "") return;
  const missing = CORE.filter((name) => !flags.has(`--${name}`)).map((name) => `--${name}`);
  if (missing.length === 0) return;
  if (event === "select")
    refuse(`rerun log with ${missing.join(", ")}`, `error: select requires ${missing.join(", ")}`);
  refuse("pass --ref <item> or all selection flags for an unreferenced complete");
}

const truthy = (value: unknown): boolean =>
  value !== undefined && value !== null && value !== false && value !== 0 && value !== "";

/** A selection value `complete` takes from its select: printable text only, else Python copies it. */
export function carried(prior: Row | undefined, key: string): string {
  const value = prior?.get(key);
  if (!truthy(value)) return "";
  return typeof value === "string" && printable.test(value) ? value : deferNow("select row text");
}

/** `_log_attempt_entry` inherits a `rubric` only when it is a mapping. */
export function rubricOf(prior: Row | undefined): object | undefined {
  const rubric = prior?.get("rubric");
  return typeof rubric === "object" && rubric !== null && !Array.isArray(rubric)
    ? rubric
    : undefined;
}

function invalidMultiplier(row: Row, line: string, tier: unknown): boolean {
  if (!row.has("quota_multiplier")) return false;
  if (tier === "fast" && fastMultiplier(row.get("quota_multiplier")) && FAST_MULTIPLIER.test(line))
    return false;
  if (tier === "ultrafast" && row.get("quota_multiplier") === null) return false;
  return row.get("quota_multiplier") !== 1 || !MULTIPLIER.test(line);
}

/** What the port copies from a select; a row that carries unmodelled values defers. */
function checkSelect({ row, line }: Seen, own: object): void {
  const tier = row.get("service_tier");
  const identity = row.get("ref_identity");
  const rubric = rubricOf(row);
  if (
    (tier !== undefined && tier !== "default" && tier !== "ultrafast" && tier !== "fast") ||
    (tier === "fast" &&
      (!fastMultiplier(row.get("quota_multiplier")) || !FAST_MULTIPLIER.test(line))) ||
    invalidMultiplier(row, line, tier) ||
    (identity !== undefined && JSON.stringify(identity) !== JSON.stringify(own)) ||
    // Python copies the mapping: one JSON writes differently from the stored text defers.
    (rubric !== undefined &&
      (!printable.test(JSON.stringify(rubric)) ||
        !line.includes(`"rubric":${JSON.stringify(rubric)}`)))
  )
    deferNow("select row carries more than the port copies");
}

/** The select a complete closes, only when the port can copy it faithfully. */
function attemptOf(
  real: string,
  flags: Flags,
  event: string,
  repo: string,
  item: Item,
  keys: Keys,
  repoKey: LogAssets["repoKey"],
): { item: Item; attempt: Attempt } {
  if (event !== "complete" || item.ref === "") return { item, attempt: {} };
  const role = text(flags, "--role") || "implementer";
  const { ref, attempt } = attemptFor(real, repo, keys, role, repoKey);
  if (attempt.select !== undefined) checkSelect(attempt.select, item.own);
  return { item: { ...item, ref }, attempt };
}

/** The warnings of a complete that has no select before it, or that repeats an earlier complete. */
export function warningsOf(attempt: Attempt, ref: string, role: string): string[] {
  const warnings: string[] = [];
  if (attempt.select === undefined)
    warnings.push(`warning: complete for ${ref} (${role}) has no earlier select; run ledger-check`);
  const done = attempt.complete?.row.get("outcome");
  if (attempt.complete !== undefined && done !== "incomplete" && done !== "blocked-design") {
    if (typeof done !== "string" || !printable.test(done)) deferNow("complete outcome text");
    warnings.push(
      `warning: ${ref} (${role}) already has a complete for this attempt (outcome ${done}); history keeps the latest \u2014 log one complete per attempt, after the review gate`,
    );
  }
  return warnings;
}

/** `--full` names the fields Python inherited from this selection. */
export function fullNotes(
  flags: Flags,
  event: string,
  prior: Row | undefined,
  ref: string,
  role: string,
): string[] {
  if (!flags.has("--full") || event !== "complete" || prior === undefined) return [];
  const inherited: string[] = [];
  for (const name of CORE)
    if (!flags.has(`--${name}`) && carried(prior, name) !== "") inherited.push(name);
  const surface = prior.get("surface");
  if (
    !flags.has("--surface") &&
    typeof surface === "string" &&
    ["subagent", "conversation"].includes(surface)
  )
    inherited.push("surface");
  if (!flags.has("--rubric") && rubricOf(prior) !== undefined) inherited.push("rubric");
  return inherited.length === 0
    ? []
    : [`note: inherited ${inherited.join(", ")} from the select of ${ref} (${role})`];
}

/** A plain attempt names `--repo` and reads no select back, which a rotated ledger would hide. */
const plainAttempt = (flags: Flags, event: string, ref: string): boolean =>
  flags.has("--repo") && !(event === "complete" && ref !== "");

/** The assets, target ledger and item a row goes to, with the select a complete closes. */
export function placeOf(
  flags: Flags,
  env: LedgerMutationEnv,
  checked: LogCheckout,
  event: string,
  ref: string,
  forge: ForgeRef | undefined,
): {
  assets: LogAssets;
  repo: string;
  ts: string;
  target: Target;
  item: Item;
  attempt: Attempt;
} {
  const assets = logAssets(env.cwd, env.assetsPath, env.env, true, true);
  const explicit = text(flags, "--repo");
  const repo =
    explicit === "" && flags.has("--repo-dir")
      ? logCheckoutRepo(checked.root, assets.repoKey, undefined, false)
      : repoOf(explicit, checked.root, assets.repoKey, false);
  const ts = stampOf(flags, env);
  if (repo === undefined)
    return refuse(
      "set Repo-name in repo policy or pass --repo <canonical name>, then rerun log",
      "error: cannot derive a repository name from this worktree",
    );
  requireSelection(flags, event, ref);
  const ledger = namedLedger(text(flags, "--ledger"), env.cwd);
  const target =
    ledger === undefined
      ? ledgerBeside(assets, plainAttempt(flags, event, ref))
      : ledgerAt(assets, ledger);
  requireSafeWriteLock(target);
  const given = itemOf(forge, checked.root, checked.input, flags, repo, ref);
  const closed = attemptOf(target.real, flags, event, repo, given.item, given.keys, assets.repoKey);
  return { assets, repo, ts, target, ...closed };
}
