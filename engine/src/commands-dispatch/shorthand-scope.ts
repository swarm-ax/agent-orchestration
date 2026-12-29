import { realpathSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";

import { requireNoPlanTransfer } from "../commands-routing/select-subject.ts";
import { aliasRepo, repoAliases, repoKey } from "../commands/landing/identity.ts";
import { repoOf, toplevel } from "../commands/ledger/log-repo.ts";
import { hasDroppedGitStateEnv, preference, type YamlMap } from "../core/entry.ts";
import { pythonRegex } from "../parity/regex.ts";
import { cleanRef } from "../projection/clean-ref.ts";
import {
  type DispatchLedgerView,
  type ReadJournal,
  transfersSet,
  watchDispatchGit,
  withoutPython,
} from "./dispatch-ledger.ts";
import {
  CONTROLS,
  hasParentLink,
  sameIdentity,
  unverified,
  wellFormedShadow,
} from "./verdict-subject.ts";

const ASCII = pythonRegex(String.raw`^[\x00-\x7f]*\Z`);
const PLAIN_REF = pythonRegex(String.raw`^#?[A-Za-z0-9](?:[A-Za-z0-9._-]{0,61}[A-Za-z0-9._])?\Z`);
const FLATTENED_ROUTE = pythonRegex(
  String.raw`-(?:pull-requests|pulls?|merge_requests|issues)-`,
  "i",
);
const SHORT_NUMBER = pythonRegex(String.raw`^(?:pr[-_]+|#)?0*([1-9][0-9]*|0)\Z`, "i");
const EXACT_SHORTHAND = pythonRegex(String.raw`^#[A-Za-z0-9][A-Za-z0-9_.:-]{0,62}\Z`);
const NUMERIC_SHORTHAND = pythonRegex(String.raw`^#([0-9]+)\Z`);
const DOUBTFUL_EDGE = pythonRegex(
  String.raw`^[\s\x00-\x1f\x7f\u180e\ufeff]|[\s\x00-\x1f\x7f\u180e\ufeff]\Z`,
);
const SCOPE_REFUSAL = "pass the same --ref and repository used for select";

type ScopeReceipt = {
  row: Readonly<Record<string, unknown>>;
  assets: YamlMap;
  view: DispatchLedgerView;
  journal?: ReadJournal;
};

type ScopeEnv = {
  cwd: string;
  repoRoot: string;
  env?: Readonly<Record<string, string | undefined>> | undefined;
};

export type ShorthandScopeDecision =
  | { status: "allow" }
  | { status: "refuse"; message: string }
  | { status: "defer"; reason: string };

function defer(reason: string): never {
  throw new Error(reason);
}

const hasDoubtfulTrimPath = (path: string): boolean =>
  path
    .split("/")
    .some(
      (segment) => segment !== "" && (segment.trim() !== segment || DOUBTFUL_EDGE.test(segment)),
    );

const ignoredEvent = (entry: Record<string, unknown>): boolean =>
  entry.event === "gate" ||
  entry.event === "usage" ||
  entry.event === "quota-sample" ||
  (entry.event === "friction" && entry.component === "skill:agent-orchestration");

const hasReceiptControl = (entry: Record<string, unknown>): boolean =>
  Boolean(entry.cap_decision) ||
  entry.blocking === true ||
  Boolean(entry.pin) ||
  Boolean(entry.pinned) ||
  Boolean(entry.disputed_authorship) ||
  Boolean(entry.author_conflict) ||
  Boolean(entry.parent_conflict) ||
  entry.ref_shadow !== undefined ||
  entry.result !== undefined ||
  entry.findings !== undefined;

const isPlainReceiptRow = (entry: Record<string, unknown>, runId: unknown): boolean => {
  if (entry.event !== "select-receipt" || entry.run_id !== runId) return false;
  if (hasReceiptControl(entry)) return false;
  const identity = entry.ref_identity;
  if (identity === undefined) return true;
  return (
    typeof identity === "object" &&
    identity !== null &&
    !Array.isArray(identity) &&
    (identity as Record<string, unknown>).kind === "unverified"
  );
};

function strings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (typeof value !== "object" || value === null) return [];
  return Object.values(value).flatMap(strings);
}

function refMatcher(ref: string): (label: string) => boolean {
  const digits = SHORT_NUMBER.exec(ref)?.[1];
  if (digits !== undefined) {
    const spelled = pythonRegex(String.raw`(?<![0-9])0*${digits}(?![0-9])`);
    return (label) => spelled.test(label);
  }
  const stem = (ref.startsWith("#") ? ref.slice(1) : ref).toLowerCase();
  return (label) => label.toLowerCase().includes(stem);
}

function labelMatches(
  entryRef: unknown,
  labels: readonly string[],
  matches: (label: string) => boolean,
): boolean {
  if (typeof entryRef === "string" && cleanRef(entryRef) === null && matches("item")) return true;
  return labels.some((label) => {
    const cleaned = cleanRef(label);
    return matches(label) || (cleaned !== null && matches(cleaned));
  });
}

// A report with only these fields cannot spend review budget, bind the receipt,
// introduce checkout evidence, or carry a correction. Unknown fields defer.
const REPORT_FIELDS = new Set(["event", "ts", "repo", "ref", "ref_identity", "run_id"]);
const SIMPLE_REPO = pythonRegex(String.raw`^[A-Za-z0-9_.-]+\Z`);
const SIMPLE_NUMBER = pythonRegex(String.raw`^#?([1-9][0-9]*)\Z`);

function harmlessOtherReport(
  entry: Record<string, unknown>,
  receipt: ScopeReceipt["row"],
  assets: YamlMap,
): boolean {
  if (entry.event !== "report" || Object.keys(entry).some((key) => !REPORT_FIELDS.has(key)))
    return false;
  if (typeof entry.repo !== "string" || !SIMPLE_REPO.test(entry.repo)) return false;
  if (typeof receipt.repo !== "string" || !SIMPLE_REPO.test(receipt.repo)) return false;
  const aliases = repoAliases(assets);
  const name = (repo: string): string => (aliasRepo(repo, aliases) ?? repo).toLowerCase();
  if (name(entry.repo) === name(receipt.repo)) return false;
  if (typeof entry.ref !== "string") return false;
  const number = SIMPLE_NUMBER.exec(entry.ref)?.[1];
  if (number === undefined) return false;
  if (entry.ts !== undefined && typeof entry.ts !== "string") return false;
  if (entry.run_id !== undefined && typeof entry.run_id !== "string") return false;
  return entry.ref_identity === undefined || sameIdentity(entry.ref_identity, unverified(number));
}

const INERT_EVENTS = new Set([
  "select-receipt",
  "select",
  "select-floor",
  "dispatch-check",
  "complete",
  "escalate",
  "friction",
]);
const ROW_CONTROLS = [
  ...CONTROLS,
  "blocking",
  "parent_conflict",
  "base",
  "head",
  "old_base",
  "old_head",
  "delta_from",
  "candidate_parent",
];

function inertRow(
  entry: Record<string, unknown>,
  receipt: ScopeReceipt["row"],
  inProject: () => boolean,
): boolean {
  if (typeof entry.event !== "string" || !INERT_EVENTS.has(entry.event)) return false;
  if (entry.run_id !== undefined && entry.run_id === receipt.run_id) return false;
  if (hasParentLink(entry) || ROW_CONTROLS.some((field) => Boolean(entry[field]))) return false;
  return entry.repo === receipt.repo && inProject();
}

function implementationRow(entry: Record<string, unknown>): Record<string, unknown> {
  const base = entry.base;
  return typeof base === "string" ? { ...entry, base: base.trim().toLowerCase() } : entry;
}

function scanScopeLedger(
  view: DispatchLedgerView,
  receipt: ScopeReceipt["row"],
  assets: YamlMap,
  ref: string,
  inProject: () => boolean,
): Record<string, unknown>[] {
  if (view.malformed !== 0) defer("ledger line needs Python");
  const matches = refMatcher(ref);
  const implementations: Record<string, unknown>[] = [];
  for (const { row: entry } of view.entries) {
    if (entry.event === "identity-correction") {
      if (!withoutPython()) defer("identity corrections need Python");
      continue;
    }
    // No Python reader decides by a well-formed mark, so the row passes the checks any row does.
    if (entry.ref_shadow !== undefined && !wellFormedShadow(entry.ref_shadow))
      defer("ledger shadow needs Python");
    if (ignoredEvent(entry) || isPlainReceiptRow(entry, receipt.run_id)) continue;
    if (entry.event === "select-receipt" && entry.run_id === receipt.run_id)
      defer("receipt carries scope state");
    if (entry.ref !== undefined && entry.ref !== null && typeof entry.ref !== "string")
      defer("ledger ref needs Python");
    const labels = [...strings(entry.ref), ...strings(entry.ref_identity)];
    if (labels.some((label) => !ASCII.test(label) || label.includes("%")))
      defer("ledger label needs Python");
    if (labelMatches(entry.ref, labels, matches)) {
      if (inertRow(entry, receipt, inProject)) continue;
      if (receipt.ref !== ref && harmlessOtherReport(entry, receipt, assets)) continue;
      defer("other rows name the requested item");
    }
    if (entry.event === "implementation") implementations.push(implementationRow(entry));
  }
  return implementations;
}

export const shorthandIdentity = (ref: string): ReturnType<typeof unverified> =>
  unverified(NUMERIC_SHORTHAND.exec(ref)?.[1] ?? "");

function requirePlainShorthand(row: ScopeReceipt["row"], requested: string): void {
  if (row.role !== "orchestrator" && row.ref !== requested) return;
  const ref = row.ref;
  if (typeof ref !== "string" || !EXACT_SHORTHAND.test(ref) || cleanRef(ref) !== ref)
    defer("unrecognized exact shorthand receipt");
  if (row.ref_identity !== undefined && !sameIdentity(row.ref_identity, shorthandIdentity(ref)))
    defer("shorthand receipt identity needs Python");
}

function requirePlainGitEnv(vars: Readonly<Record<string, string | undefined>>): void {
  if (hasDroppedGitStateEnv(vars)) defer("git environment needs Python");
  for (const name of ["GIT_DIR", "GIT_WORK_TREE"])
    if (vars[name] !== undefined && !isAbsolute(vars[name]))
      defer("relative Git selectors need Python");
}

function watchCheckout(
  { row, journal }: ScopeReceipt,
  env: ScopeEnv,
  vars: Readonly<Record<string, string | undefined>>,
): void {
  const watch = (into: ReadJournal): void => watchDispatchGit(into, env.cwd, env.repoRoot, vars);
  if (row.role === "orchestrator") return watch(journal ?? defer("no read journal"));
  try {
    if (journal !== undefined) watch(journal);
  } catch {
    return;
  }
}

function checkShorthandScope(
  ref: string,
  accepted: ScopeReceipt,
  env: ScopeEnv,
): ShorthandScopeDecision {
  const { row, assets, view } = accepted;
  if (row.exact_shorthand !== true) return { status: "allow" };
  requirePlainShorthand(row, ref);
  if (!PLAIN_REF.test(ref) || FLATTENED_ROUTE.test(ref)) defer("ref spelling needs Python");
  if ((row.base ?? null) !== null || (row.head ?? null) !== null) defer("a final range receipt");
  if (transfersSet(preference(assets, "review.repo_transfers"))) defer("repository transfers");
  const vars = env.env ?? defer("no environment");
  requirePlainGitEnv(vars);
  if (hasDoubtfulTrimPath(env.cwd) || hasDoubtfulTrimPath(env.repoRoot))
    defer("checkout path needs Python");
  const where = { cwd: env.cwd, env: vars };
  const top = toplevel(where);
  watchCheckout(accepted, env, vars);
  if (
    realpathSync.native(top ?? resolve(env.cwd)) !==
    realpathSync.native(resolve(env.cwd, env.repoRoot))
  )
    defer("checkout root needs Python");
  const aliases = repoAliases(assets);
  const alias = (name: string): string => aliasRepo(name, aliases) ?? name;
  const inProject = (): boolean => repoOf("", where, alias) === row.repo;
  const implementations = scanScopeLedger(view, row, assets, ref, inProject);
  if (implementations.length > 0) requireNoPlanTransfer(implementations, where);
  if (row.ref !== ref) return { status: "refuse", message: SCOPE_REFUSAL };
  return inProject() ? { status: "allow" } : { status: "refuse", message: SCOPE_REFUSAL };
}

export function matchesRepoName(raw: string, repo: unknown, assets: YamlMap): boolean {
  // Python compares the name as given, so anything path-shaped is left to it.
  const name = raw.trim();
  return repoKey(name) === name && aliasRepo(name, repoAliases(assets)) === repo;
}

export function shorthandScope(
  ref: string,
  accepted: ScopeReceipt,
  env: ScopeEnv,
): ShorthandScopeDecision {
  try {
    return checkShorthandScope(ref, accepted, env);
  } catch (error) {
    return {
      status: "defer",
      reason: error instanceof Error ? error.message : "shorthand scope needs Python",
    };
  }
}
