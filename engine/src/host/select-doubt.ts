// What a scan of the ledger could not settle for an item, and when that stops the call.
import { deferNow } from "../commands-dispatch/result.ts";
import type { Subject } from "../commands-dispatch/verdict-subject.ts";
import { aliasRepo, type Aliases } from "../commands/landing/identity.ts";
import { cleanRef } from "../projection/clean-ref.ts";
import {
  ambiguousPath,
  CONTROLS,
  hasParentLink,
  LOCAL_KEYS,
  parseGithubForge,
  refMatchesForge,
  sameIdentity,
  UNVERIFIED_KEYS,
} from "./other-identity.ts";
import { plainForeign, wellFormedShadow } from "./select-history.ts";

// Events Python's `ranking_rows()` (`orch_selection_history.py` `_FIELDS` + `_SHADOW_EXTRA_BYTES`)
// scans during `select`. If a raw ledger line contains `\u` or any quoted token below, Python
// parses the row even when `row.event` is outside this set.
const PARSED_EVENT_TOKENS = [
  "ReviewFindingAdjudicated",
  "capacity",
  "select",
  "review-round",
  "review-cap",
  "escalate",
  "complete",
  "friction",
  "failure",
  "stalled-tick",
  "select-receipt",
  "dispatch-check",
  "revert",
  "quota-sample",
  "implementation",
  "identity-correction",
  "self-review",
  "select-floor",
  "merge-review-chain",
  "dispatch",
  "dispatch-hold",
  "dispatch-exempt",
  "scope",
  "plan",
].map((event) => `"${event}"`);

// Events outside `_PARSED_EVENT_BYTES` that Python skips completely when the raw line matches
// neither `\u` nor any quoted scanned event token.
const UNSCANNED_SELECT_EVENTS = new Set<unknown>([
  "filing",
  "report",
  "retro",
  "retro-upstream",
  "board-nudge",
  "handback-receipt",
]);

// Scanned plain work events (never review-round, review-cap, implementation, or identity-correction)
// that Python accepts without hold or advisory when repo, ref_identity, and ref all match the
// subject's repository. Callers record `"uncertain"` (never `"skip"`) so own review history holds.
const SCANNED_PLAIN_WORK_EVENTS = new Set<unknown>([
  "select",
  "select-receipt",
  "select-floor",
  "dispatch-check",
  "dispatch",
  "dispatch-hold",
  "dispatch-exempt",
  "complete",
  "friction",
  "escalate",
  "failure",
  "self-review",
  "merge-review-chain",
  "revert",
  "scope",
  "plan",
  "stalled-tick",
]);

type SelectSubject = {
  ref: string;
  repo: string;
  identity?: Record<string, unknown> | undefined;
  aliases?: Aliases | undefined;
};

function sameRepoUnverified(id: Record<string, unknown>, subject: SelectSubject): boolean {
  if (!Object.keys(id).every((k) => UNVERIFIED_KEYS.has(k)) || id.item_kind !== "unknown")
    return false;
  if (id.claim === "" || id.claim === undefined) return true;
  if (typeof id.claim !== "string") return false;
  const claim = id.claim.toLowerCase();
  const repoPath =
    typeof subject.identity?.repo_path === "string" ? subject.identity.repo_path.toLowerCase() : "";
  const rowRepo = subject.aliases === undefined ? id.claim : aliasRepo(id.claim, subject.aliases);
  return (
    rowRepo === subject.repo ||
    (repoPath !== "" && (claim === repoPath || claim === `github.com/${repoPath}`))
  );
}

function sameRepoIdentity(held: unknown, subject: SelectSubject): boolean {
  if (held === undefined) return true;
  const target = subject.identity;
  if (target !== undefined && sameIdentity(held, target)) return true;
  if (typeof held !== "object" || held === null || Array.isArray(held)) return false;
  const id = held as Record<string, unknown>;
  if (id.version !== 1) return false;
  if (id.kind === "local")
    return (
      Object.keys(id).every((k) => LOCAL_KEYS.has(k)) &&
      id.namespace === subject.repo &&
      (id.external === undefined || id.external === null)
    );
  if (id.kind === "unverified") return sameRepoUnverified(id, subject);
  const fact = parseGithubForge(held);
  if (fact === undefined || fact.kind !== "pr" || ambiguousPath(fact.repoPath)) return false;
  if (target?.kind !== "pr" || typeof target.repo_path !== "string") return false;
  return fact.repoPath === target.repo_path && fact.itemId === target.item_id;
}

function sameRepoRef(label: unknown, subject: SelectSubject): boolean {
  if (typeof label !== "string") return false;
  if (label === subject.ref || label === cleanRef(subject.ref)) return true;
  const target = subject.identity;
  if (
    target?.kind !== "pr" ||
    typeof target.repo_path !== "string" ||
    typeof target.item_id !== "string" ||
    ambiguousPath(target.repo_path)
  )
    return false;
  const canonical = `github.com/${target.repo_path}#${target.item_id}`;
  if (label === canonical || label === cleanRef(canonical)) return true;
  const fact = { kind: "pr" as const, repoPath: target.repo_path, itemId: target.item_id };
  return refMatchesForge(label, canonical, target.repo_path, fact);
}

function isUnscannedLine(event: unknown, rawLine: string | undefined): boolean {
  return (
    UNSCANNED_SELECT_EVENTS.has(event) &&
    rawLine !== undefined &&
    !rawLine.includes("\\u") &&
    !PARSED_EVENT_TOKENS.some((token) => rawLine.includes(token))
  );
}

/** Whether `select` can treat a plain non-cap row as non-blocking (never weakening holds). */
export function plainSelectIgnore(
  row: Record<string, unknown>,
  subject: SelectSubject,
  rawLine?: string,
): boolean {
  if (row.ref_shadow !== undefined || !plainForeign(row)) return false;
  if (isUnscannedLine(row.event, rawLine)) return true;
  if (!SCANNED_PLAIN_WORK_EVENTS.has(row.event)) return false;
  const rowRepo = subject.aliases === undefined ? row.repo : aliasRepo(row.repo, subject.aliases);
  return (
    rowRepo === subject.repo &&
    sameRepoIdentity(row.ref_identity, subject) &&
    sameRepoRef(row.ref, subject)
  );
}

/** Records an own row no tentative one may be read beside, whatever identity it carries: it is
 * authorship, a control, a parent link or a damaged shadow mark. */
export function noteOwn(row: Record<string, unknown>, own: boolean, doubts: Set<unknown>): void {
  if (!own) return;
  if (
    row.event === "implementation" ||
    hasParentLink(row) ||
    CONTROLS.some((field) => Boolean(row[field])) ||
    (row.ref_shadow !== undefined && !wellFormedShadow(row.ref_shadow))
  )
    doubts.add("guarded");
}

/** Records another repository's row: a tentative one, or the event Python prints an advisory about.
 * Selection compares both review events through Python's cap reader, which reports one mismatch. */
export function noteElsewhere(
  advised: boolean | "tentative",
  event: unknown,
  { selecting, passed, doubts }: { selecting: boolean; passed: Set<unknown>; doubts: Set<unknown> },
): void {
  if (advised === "tentative") doubts.add(advised);
  else if (advised) passed.add(selecting && event === "review-cap" ? "review-round" : event);
}

/** An uncertain row stops a call with review history of its own. A tentative one, which only
 * `select` passes, also yields to another repository's round or cap and to a guarded own row. */
export function requireSettled(
  doubts: ReadonlySet<unknown>,
  ownHistory: boolean,
  passed: ReadonlySet<unknown>,
): void {
  const tentative = doubts.has("tentative");
  if (
    ((tentative || doubts.has("uncertain")) && ownHistory) ||
    (tentative && (passed.has("review-round") || doubts.has("guarded")))
  )
    deferNow("other rows name the pull request");
}

export function dispatchReviewRow(
  row: Record<string, unknown>,
  subject: Subject,
): "same" | "distinct" | undefined {
  if (subject.numberedReview === undefined || !plainForeign(row)) return;
  if (row.ref_shadow !== undefined || row.component === "skill:agent-orchestration") return;
  const { path, number } = subject.numberedReview;
  const sameRepo =
    subject.aliases !== undefined && aliasRepo(row.repo, subject.aliases) === subject.repo;
  if (row.ref_identity === undefined)
    return sameRepo && row.ref === subject.ref ? "same" : undefined;
  const fact = provenReview(row, number);
  if (fact === undefined) return;
  if (sameRepo && fact.repoPath === path && fact.route === undefined) return "same";
  if (
    row.event === "review-cap" &&
    !sameRepo &&
    fact.repoPath !== path &&
    subject.elsewhere({ ...row, event: "review-round" }) === false
  )
    return "distinct";
  return undefined;
}

function provenReview(row: Record<string, unknown>, number: string) {
  const fact = parseGithubForge(row.ref_identity);
  if (fact === undefined) return;
  if (fact.kind !== "pr" || fact.itemId !== number || ambiguousPath(fact.repoPath)) return;
  const canonical = `github.com/${fact.repoPath}#${number}`;
  if (canonical.length >= 64 || (row.ref !== canonical && row.ref !== cleanRef(canonical))) return;
  return fact;
}
