import { deferNow } from "../commands-dispatch/result.ts";
import { unverified as unverifiedIdentity } from "../commands/ledger/attempt.ts";
// Which rows under the pull request's number are another repository's own items. Anything that could
// make Python count one for this pull request (a name the checkout declared before, commits it
// holds, an advisory other than the round's) leaves the row to Python.
import type { git } from "../commands/ledger/log-repo.ts";
import { runGit, spawnTextExec } from "../core/entry.ts";
import { pythonRegex } from "../parity/regex.ts";
import { cleanRef } from "../projection/clean-ref.ts";
import {
  ambiguousPath,
  classifyOtherItem,
  isRecord,
  safeShortLabel,
  selectPullLabel,
  parseGithubForge,
  sameIdentity,
  UNVERIFIED_KEYS,
} from "./other-identity.ts";
import { foreignPr, plainForeign } from "./select-history.ts";

// The labels that name no repository by themselves, as `_claim` reads them: `N`, `pr N`, `#N`,
// `name#N`, and the suffixed forms it claims nothing from.
const SHORT = pythonRegex(String.raw`^(?:pr[-_ #]+|#)?([0-9]+)\Z`, "i");
const NAMED = pythonRegex(String.raw`^([a-z0-9_.-]+)#([0-9]+)\Z`, "i");
const SUFFIXED = pythonRegex(String.raw`^(?:pr-|#)?[0-9]+-[a-z0-9-]+\Z`, "i");
// The cap reader compares rounds and decisions. Other readers can still use work rows.
const NON_CAP_WORK_EVENTS = new Set<unknown>([
  "select",
  "select-receipt",
  "select-floor",
  "dispatch-check",
  "dispatch",
  "dispatch-hold",
  "dispatch-exempt",
  "friction",
  "escalate",
  "failure",
  "complete",
  "implementation",
  "self-review",
  "merge-review-chain",
  "revert",
  "scope",
  "plan",
  "board-nudge",
  "stalled-tick",
  "filing",
  "report",
  "retro",
  "retro-upstream",
  "handback-receipt",
]);

export function selectionNotice(row: Record<string, unknown>): boolean | undefined {
  if (!plainForeign(row)) return;
  if (row.event === "review-round" || row.event === "review-cap") return true;
  return NON_CAP_WORK_EVENTS.has(row.event) ? false : undefined;
}

function workNotice(
  row: Record<string, unknown>,
  selecting: boolean,
  match: boolean | undefined,
): boolean | undefined {
  if (selecting && match === true && selectionNotice(row) === false) return false;
  return match;
}

/** Select can read a saved cap under either spelling of the verified pull request. */
export function sameSelectionCap(
  row: Record<string, unknown>,
  { repo, ref, identity }: { repo: string; ref: string; identity: Record<string, unknown> },
  allowAdapter: boolean,
): boolean {
  if (row.repo !== repo || identity.kind !== "pr" || !plainForeign(row)) return false;
  if (row.ref !== ref && row.ref !== cleanRef(ref)) return false;
  if (sameIdentity(row.ref_identity, identity)) return true;
  if (!allowAdapter) return false;
  // An adapter can prove the same PR independently of the checkout's fetch remote.
  const fact = parseGithubForge(row.ref_identity);
  return (
    fact?.kind === "pr" &&
    fact.repoPath === identity.repo_path &&
    fact.itemId === identity.item_id &&
    fact.route === undefined &&
    !ambiguousPath(fact.repoPath)
  );
}

const SHA = pythonRegex(String.raw`^[0-9a-f]{40}(?:[0-9a-f]{24})?\Z`);
// The fields by which Python ties a row to a checkout that holds its commits.
const RANGE = ["base", "head", "old_base", "old_head", "delta_from", "candidate_parent"];
// A repository name Python prints: anything else, it reads as naming no project.
const PLAIN = pythonRegex(String.raw`^[\w.-]+\Z`);
const DECLARED = pythonRegex(String.raw`repo-name(.*)`, "i");
// What `Repo-name` does not allow: Python's `\w` covers every alphabet.
const NAME = pythonRegex(String.raw`[^\w.-]+`);
const DELETED = pythonRegex(String.raw`^0+\Z`);
// Both policy files, from the top of the checkout wherever the call runs.
const FILES = [":(top).agents/orchestration.md", ":(top)AGENTS.md"];
// Every version, whatever the user's `log.showRoot`, `log.diffMerges` and `diff.relative` say.
const VERSIONS = ["log", "--all", "--root", "--diff-merges=separate", "--no-relative"];
const BLOBS = ["--no-renames", "--raw", "--no-abbrev", "--format=", "--", ...FILES];

type Where = Parameters<typeof git>[0];

/** Git on the objects already here: a partial clone is never fetched into. */
function local(where: Where, argv: readonly string[]): ReturnType<typeof runGit> {
  const env = { ...where.env, GIT_NO_LAZY_FETCH: "1" };
  return runGit(spawnTextExec, ["--no-replace-objects", ...argv], { cwd: where.cwd, env });
}

/** Whether the row names an object this checkout holds, or anything that is not a full object ID. */
function tied(row: Record<string, unknown>, hasObject: (oid: string) => boolean): boolean {
  return RANGE.some((field) => {
    const value = row[field];
    if (value === undefined || value === null) return false;
    if (typeof value !== "string" || !SHA.test(value)) return true;
    return hasObject(value);
  });
}

/** Every version of either policy file on any ref, and whether one was ever a symbolic link. */
function policyVersions(where: Where): { blobs: string[]; linked: boolean } {
  const listed = local(where, [...VERSIONS, ...BLOBS]);
  if (listed.code !== 0) deferNow("the policy history is not readable");
  const blobs = new Set<string>();
  let linked = false;
  for (const line of listed.stdout.split("\n")) {
    if (!line.startsWith(":")) continue;
    const [, mode, , blob] = line.split(" ");
    linked ||= mode === "120000";
    if (blob !== undefined && !DELETED.test(blob)) blobs.add(blob);
  }
  return { blobs: [...blobs], linked };
}

/** The lines of these versions that hold one of the words, in any case. */
function policyLines(where: Where, blobs: readonly string[], words: readonly string[]): string[] {
  if (blobs.length === 0) return [];
  const wanted = words.flatMap((word) => ["-e", word]);
  const found = local(where, ["grep", "--text", "-i", "-h", "-F", ...wanted, ...blobs]);
  // 1 is "no line matches"; anything else, such as a blob that is not here, defers.
  if (found.code !== 0 && found.code !== 1) deferNow("a policy version is not readable");
  return found.stdout.split("\n").filter((line) => line !== "");
}

/** Every name a `Repo-name` line has held in any version of the policy files, on any ref. */
function declared(where: Where): string[] {
  return policyLines(where, policyVersions(where).blobs, ["repo-name"]).flatMap((line) => {
    const value = DECLARED.exec(line)?.[1];
    return value === undefined ? [] : value.split(NAME).filter((name) => name !== "");
  });
}

/** Another repository's work row under the bare number, whose identity claims no repository. */
function unclaimedWork(row: Record<string, unknown>, number: string): "tentative" | undefined {
  const { ref: label, ref_identity: held, event } = row;
  if (event === "implementation" || selectionNotice(row) !== false) return;
  if (typeof label !== "string" || SHORT.exec(label)?.[1] !== number) return;
  const unclaimed =
    isRecord(held) &&
    Object.keys(held).every((key) => UNVERIFIED_KEYS.has(key)) &&
    held.version === 1 &&
    held.kind === "unverified" &&
    held.claim === "" &&
    held.item_id === number;
  return unclaimed ? "tentative" : undefined;
}

export interface OtherItemEvidence {
  declaredNames: () => string[];
  hasObject: (oid: string) => boolean;
}

interface Checkout {
  repo: string;
  number: string;
  alias: (name: string) => string;
  where: Where;
  ref?: string;
  path?: string;
  remotes?: ReadonlySet<string> | undefined;
  selectRemotes?: () => ReadonlySet<string> | undefined;
  evidence?: OtherItemEvidence | undefined;
}

/** For a row of another repository: whether Python's advisory is about it. `undefined` when the row
 * could stand for this pull request. `tentative` passes it only for a `select` with no review
 * history under the number. */
export function otherItems({
  repo,
  number,
  alias,
  where,
  ref,
  path,
  remotes,
  evidence,
  selectRemotes,
}: Checkout) {
  const fold = (name: string): string => alias(name).toLowerCase();
  let names: Set<string> | undefined;
  const declaredNames = (): Set<string> =>
    (names ??= new Set((evidence?.declaredNames() ?? declared(where)).map(fold)));
  const hasObject =
    evidence?.hasObject ?? ((oid) => local(where, ["cat-file", "-e", oid]).code === 0);
  const isForeign = (row: Record<string, unknown>): boolean => {
    const other = row.repo;
    if (typeof other !== "string" || !PLAIN.test(other)) return false;
    const own = fold(other);
    return own !== fold(repo) && !declaredNames().has(own) && !tied(row, hasObject);
  };
  const legacyShort = (row: Record<string, unknown>, label: string): boolean | undefined => {
    const other = row.repo;
    if (typeof other !== "string" || !PLAIN.test(other)) return undefined;
    const own = fold(other);
    if (own === fold(repo)) return undefined;
    const short = SHORT.exec(label);
    const named = short === null ? NAMED.exec(label) : null;
    if (short === null && named === null && !SUFFIXED.test(label)) return undefined;
    if (named !== null && fold(named[1] ?? "") !== own) return undefined;
    if (declaredNames().has(own) || tied(row, hasObject)) return undefined;
    return (short?.[1] ?? named?.[2]) === number;
  };
  const verified = path !== undefined && ref !== undefined && ref.length < 64;
  // Another repository's row with an identity of its own, for a `select` of the bare number.
  const heldElsewhere = (row: Record<string, unknown>, listed: NonNullable<typeof selectRemotes>) =>
    isForeign(row) ? (foreignPr(row, number, listed) ?? unclaimedWork(row, number)) : undefined;
  return (row: Record<string, unknown>, selecting = false): boolean | "tentative" | undefined => {
    const { ref: label, ref_identity: held, event } = row;
    if (typeof label !== "string") return;
    if (selecting && selectRemotes !== undefined && held !== undefined && row.repo !== repo) {
      return heldElsewhere(row, selectRemotes);
    }
    const verifiedSelect = selecting && verified;
    if (event === "review-cap" && (!verifiedSelect || held !== undefined)) return;
    if (held === undefined) {
      const legacy = legacyShort(row, label);
      if (legacy === true && verifiedSelect) return selectionNotice(row);
      if (event === "review-cap") return;
      if (legacy !== undefined) return workNotice(row, selecting, legacy);
    }
    if (path === undefined || ref === undefined) return;
    const match = classifyOtherItem(row, {
      repo,
      ref,
      path,
      number,
      remotes,
      fold,
      isForeign,
      isDeclared: (name) => declaredNames().has(name),
    });
    return workNotice(row, selecting, match);
  };
}

// _dispatch_result adds request only for item dispatch, whose item ID cannot be #N.
// The store adds host_id when available and _ledger_order in an ordered ledger.
const CHECK_REQUIRED = [
  "event",
  "idempotency_key",
  "mismatches",
  "missing",
  "ref",
  "ref_identity",
  "repo",
  "result",
  "skill_version",
  "ts",
];
const CHECK_ATTRIBUTION = ["harness", "host_id", "provider", "provider_instance"];
const CHECK_FIELDS = new Set([
  ...CHECK_REQUIRED,
  ...CHECK_ATTRIBUTION,
  "_ledger_order",
  "ref_shadow",
]);
const VERIFIED_FIELDS = new Set([
  ...CHECK_FIELDS,
  "effective",
  "exact_run",
  "run_id",
  "executed_model",
]);

function checkMetadata(row: Record<string, unknown>): boolean {
  const order = row._ledger_order;
  if (
    order !== undefined &&
    (typeof order !== "number" || !Number.isSafeInteger(order) || order < 1)
  )
    return false;
  return (
    CHECK_REQUIRED.every((field) => Object.hasOwn(row, field)) &&
    CHECK_ATTRIBUTION.every((field) => row[field] === undefined || typeof row[field] === "string")
  );
}

// A direct check can have no turn. Python writes effective and run_id together,
// omits exact_run on legacy replay and records executed_model only for a binding.
function verifiedTurn(row: Record<string, unknown>): boolean {
  if (row.run_id === undefined)
    return (
      row.effective === undefined && row.exact_run === undefined && row.executed_model === undefined
    );
  return (
    typeof row.effective === "string" &&
    (row.exact_run === undefined || row.exact_run === true) &&
    (row.executed_model === undefined || typeof row.executed_model === "string")
  );
}

function unresolvedMark(mark: unknown, reader: string, current: string): boolean {
  return (
    isRecord(mark) &&
    Object.keys(mark).length === 3 &&
    mark.reader === reader &&
    mark.current === current &&
    mark.shadow === "unresolved"
  );
}

// _dispatch_result only stores a turn and effective settings on a successful check.
export function unverifiedCheck(row: Record<string, unknown>, item: string): boolean {
  if (row.event !== "dispatch-check" || row.ref !== `#${item}`) return false;
  const marks = row.ref_shadow;
  if (
    marks !== undefined &&
    (!Array.isArray(marks) || marks.length !== 1 || !unresolvedMark(marks[0], "dispatch", "same"))
  )
    return false;
  if (!sameIdentity(row.ref_identity, unverifiedIdentity(item)) || !checkMetadata(row))
    return false;
  const verified = row.result === "ok";
  if (verified ? !verifiedTurn(row) : row.result !== "unverified" && row.result !== "mismatch")
    return false;
  const fields = verified ? VERIFIED_FIELDS : CHECK_FIELDS;
  return Object.keys(row).every((field) => fields.has(field));
}

// Change.decorate records the first occurrence of each difference. The cap reader runs
// before the shorthand receipt binds. Later dispatches do not replay these diagnostics.
function shorthandShadow(raw: unknown): boolean {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 3) return false;
  if (!unresolvedMark(raw[raw.length - 1], "dispatch", "same")) return false;
  if (raw.length === 1) return true;
  if (unresolvedMark(raw[0], "cap", "same"))
    return raw.length === 2 || unresolvedMark(raw[1], "cap", "distinct");
  return (
    unresolvedMark(raw[0], "cap", "distinct") &&
    (raw.length === 2 || unresolvedMark(raw[1], "cap", "same"))
  );
}

export function unverifiedSelect(
  row: Record<string, unknown>,
  { repo, path, item }: { repo: string; path: string; item: string },
): boolean {
  const { ref, ref_identity: fact } = row;
  if (row.event !== "select" || !safeShortLabel(ref) || !isRecord(fact)) return false;
  if (Object.hasOwn(row, "ref_shadow"))
    return (
      ref === `#${item}` &&
      row.exact_shorthand === true &&
      row.exact_run === true &&
      sameIdentity(fact, unverifiedIdentity(item)) &&
      shorthandShadow(row.ref_shadow)
    );
  const remote = `github.com/${path}`;
  const claim = fact.claim;
  if (claim !== "" && claim !== repo && claim !== path && claim !== remote) return false;
  const pull = selectPullLabel(ref, path, item);
  const short = [item, `#${item}`, `pr-${item}`].includes(ref);
  if (
    !pull &&
    !short &&
    ref !== `${path}#${item}` &&
    ![repo, path, remote].some((name) => ref === cleanRef(`${name}#${item}`))
  )
    return false;
  const item_kind = pull && fact.item_kind === "pr" ? "pr" : "unknown";
  return sameIdentity(fact, { ...unverifiedIdentity(item), claim, item_kind });
}
