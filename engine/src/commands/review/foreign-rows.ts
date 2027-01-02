// #617 RR-1: a same-ref row of another project that Python's admission provably leaves out. Python
// judges projects by identity projection, and commits shared with the checkout make it hold; only a
// provably disjoint local, PR, or unverified row with no such evidence is admitted here. Every
// other shape stays Python's.
import { pythonRegex } from "../../parity/regex.ts";
import { aliasRepo, repoKey, validRepoName, type Aliases } from "../landing/identity.ts";
import { repoNameLog } from "./checkout-identity.ts";
import {
  crossProjectRequest,
  disjointCrossProject,
  hasForeignVeto,
  type CrossProjectDeps,
  type CrossProjectRequest,
  type RowFields,
} from "./foreign-pr-rows.ts";
import { policyAtCommit } from "./policy-at-commit.ts";
import { isCommitSha } from "./refs.ts";
import type { Git } from "./refs.ts";
import { selectedPolicy } from "./round-policy.ts";

const EVENTS = ["review-round", "self-review", "select", "complete", "dispatch-check"];
// No commit, shadow, link, obligation or cap field: an unknown key is evidence Python might read.
const KEYS = (
  "event repo ref ref_identity run_id role provider model effort result complexity risk ts " +
  "skill_version host_id idempotency_key"
).split(" ");

const FORGE_LIKE = pythonRegex(String.raw`[#/]|\A(?:pr[-_ ]*)?\d+\Z`, "i");

const isFields = (value: unknown): value is RowFields => value instanceof Map;

/** Whether `row`'s stored identity is the local label of its own project, or absent. */
function ownLocal(row: RowFields, repo: string, label: string): boolean {
  if (![...row.keys()].includes("ref_identity")) return true;
  const id = row.get("ref_identity");
  return (
    isFields(id) &&
    [...id.keys()].length === 4 &&
    id.get("version") === 1 &&
    id.get("kind") === "local" &&
    id.get("namespace") === repo &&
    id.get("local_id") === label
  );
}

/** The row's project when nothing but its label links it to another one, else undefined. */
function isolated(row: RowFields, label: string, allowed: string[]): string | undefined {
  const repo = row.get("repo");
  if (typeof repo !== "string" || !validRepoName(repo)) return undefined;
  // A numbered or qualified label can name a forge item, which Python compares across projects.
  if (FORGE_LIKE.test(label) || row.get("ref") !== label) return undefined;
  const event = row.get("event");
  if (typeof event !== "string" || !EVENTS.includes(event)) return undefined;
  for (const key of row.keys())
    if (typeof key !== "string" || !allowed.includes(key)) return undefined;
  return ownLocal(row, repo, label) ? repo : undefined;
}

export const isolatedProject = (row: RowFields, label: string): string | undefined =>
  isolated(row, label, KEYS);

const LOG = "--no-replace-objects log --all -m --root --no-textconv --format=%H%x20%P -GRepo-name";
const POLICIES = [".agents/orchestration.md", "AGENTS.md"];
const SPACE = pythonRegex(String.raw`\s+`);

/** Every `Repo-name` the checkout's history declares, or undefined when it cannot be ruled out. */
export function declaredNames(root: string, git: Git): readonly string[] | undefined {
  const shallow = git(["rev-parse", "--is-shallow-repository"]);
  const log = git([...LOG.split(" "), "HEAD", "--", ...POLICIES]);
  if (shallow.code !== 0 || shallow.text.trim() !== "false" || log.code !== 0) return undefined;
  const names: string[] = [];
  try {
    for (const commit of new Set(["HEAD", ...log.text.split(SPACE)])) {
      if (commit === "") continue;
      const policy = policyAtCommit(root, commit, git);
      if (policy.errors.length > 0) return undefined;
      const name = policy.fields.get("Repo-name");
      if (name !== undefined) names.push(name);
    }
  } catch {
    return undefined;
  }
  return names;
}

export type CommittedRepoHistory = {
  readonly current: string | null;
  readonly committed: readonly string[];
  readonly complete: boolean;
  readonly shallow: boolean;
  readonly ambiguousRepoName: boolean;
  readonly unreadablePolicy: boolean;
  readonly ambiguousCommit: string | null;
  readonly unreadableCommit: string | null;
};

function currentAuthoritative(root: string, aliases: Aliases) {
  try {
    const [, policy] = selectedPolicy(root, true);
    if (policy.errors.some((e) => e.startsWith("cannot read ")))
      return { current: null, ambiguous: false };
    if (policy.invalidFields.has("Repo-name")) return { current: null, ambiguous: true };
    const raw = policy.fields.get("Repo-name");
    if (raw === undefined || !validRepoName(raw)) return { current: null, ambiguous: false };
    return { current: aliasRepo(repoKey(raw), aliases), ambiguous: false };
  } catch {
    return { current: null, ambiguous: false };
  }
}

const safeBaseTip = (baseTip: string | null | undefined): string | null =>
  typeof baseTip === "string" && !baseTip.startsWith("-") && isCommitSha(baseTip.toLowerCase())
    ? baseTip
    : null;

function inspectCommit(
  root: string,
  commit: string,
  git: Git,
  aliases: Aliases,
  out: Set<string>,
): "ok" | "ambiguous" | "unreadable" {
  try {
    const policy = policyAtCommit(root, commit, git);
    if (policy.errors.some((e) => e.startsWith("cannot read "))) return "unreadable";
    if (policy.invalidFields.has("Repo-name")) return "ambiguous";
    const raw = policy.fields.get("Repo-name");
    if (raw !== undefined && validRepoName(raw)) {
      const key = repoKey(raw);
      out.add(key);
      const mapped = aliasRepo(key, aliases);
      if (mapped !== null) out.add(mapped);
    }
    return "ok";
  } catch {
    return "unreadable";
  }
}

function collectHistoryCommits(
  safeGit: Git,
  safeTip: string | null,
): { commits: string[]; logFailed: boolean } {
  const revisions = safeTip !== null ? ["HEAD", safeTip] : ["HEAD"];
  let log = repoNameLog(safeGit, revisions);
  const initialFailed = log.code !== 0;
  if (initialFailed && safeTip !== null) log = repoNameLog(safeGit, ["HEAD"]);
  const commits = new Set<string>(revisions);
  if (log.code === 0) {
    for (const tok of log.text.split(SPACE)) if (tok !== "") commits.add(tok);
  }
  return { commits: [...commits].sort(), logFailed: initialFailed || log.code !== 0 };
}

/** Positive-witness `Repo-name` history over `HEAD` (+ optional `baseTip`), without `--all`. */
export function committedRepoHistory(
  root: string,
  git: Git,
  baseTip: string | null = null,
  aliases: Aliases = new Map(),
): CommittedRepoHistory {
  const safeGit: Git = (args, input) =>
    git(
      [
        "--no-replace-objects",
        ...(args[0] === "log"
          ? ["log", "--no-textconv", "--regexp-ignore-case", ...args.slice(1)]
          : args),
      ],
      input,
    );
  const wt = currentAuthoritative(root, aliases);
  let [ambiguousRepoName, unreadablePolicy] = [wt.ambiguous, false];
  let [ambiguousCommit, unreadableCommit]: [string | null, string | null] = [null, null];
  const shallowRes = safeGit(["rev-parse", "--is-shallow-repository"]);
  const shallow = shallowRes.code === 0 && shallowRes.text.trim() === "true";
  if (shallowRes.code !== 0 || (!shallow && shallowRes.text.trim() !== "false"))
    unreadablePolicy = true;
  const safeTip = safeBaseTip(baseTip);
  const { commits, logFailed } = collectHistoryCommits(safeGit, safeTip);
  if (logFailed) {
    unreadablePolicy = true;
    unreadableCommit ??= safeTip;
  }
  const committedSet = new Set<string>();
  for (const commit of commits) {
    const status = inspectCommit(root, commit, safeGit, aliases, committedSet);
    if (status === "ambiguous") {
      ambiguousRepoName = true;
      ambiguousCommit ??= commit;
    } else if (status === "unreadable") {
      unreadablePolicy = true;
      unreadableCommit ??= commit;
    }
  }
  return {
    current: wt.current,
    committed: [...committedSet].sort(),
    complete: !shallow && !ambiguousRepoName && !unreadablePolicy,
    shallow,
    ambiguousRepoName,
    unreadablePolicy,
    ambiguousCommit,
    unreadableCommit,
  };
}

export type History = () => readonly string[] | undefined;

/** Folds case and aliases, so a differently cased old name is not another project. */
function projectName(aliases: Aliases): (value: string) => string {
  const folded = new Map<string, string>();
  for (const old of aliases.keys())
    folded.set(old.toLowerCase(), (aliases.get(old) ?? old).toLowerCase());
  return (value) => {
    const key = repoKey(value).toLowerCase();
    return folded.get(key) ?? key;
  };
}

/**
 * Whether `other`, as `isolatedProject` read it, can be neither `repo` nor another name for it,
 * now or in the checkout's history: a renamed checkout keeps its rows under the old name.
 */
export function disjointFrom(
  other: string | undefined,
  repo: string,
  aliases: Aliases,
  history: History,
): boolean {
  if (other === undefined) return false;
  const name = projectName(aliases);
  if (name(other) === name(repo)) return false;
  const declared = history();
  return declared !== undefined && declared.every((past) => name(past) !== name(other));
}

const COMMITS = ["base", "head", "old_base", "old_head", "delta_from", "candidate_parent"];
const REVIEW_KEYS = [...KEYS, ...COMMITS];
const REASON = "cross-project ref requires Python admission";

export function recordedCommits(row: RowFields): string[] {
  return COMMITS.flatMap((field) => {
    const value = row.get(field);
    if (typeof value !== "string" || !isCommitSha(value.toLowerCase())) return [];
    return [value.toLowerCase()];
  });
}

export interface Evidence {
  shared(
    ids: ReadonlySet<string>,
    projects: ReadonlySet<string>,
    repo: string,
  ): boolean | undefined;
  defer(reason: string): never;
}

type ForeignDeps = Evidence & CrossProjectDeps;

/** Collect formerly deferred foreign rows whose commits can be ruled out locally. Local rows
 * suppress TS-only checkout advisories; PR/unverified rows keep Python's shadow advisories. */
function collectEvidence(
  q: { raw: string; label: string; repo: string; noLand?: boolean },
  d: ForeignDeps,
  forge: boolean,
) {
  const ids = new Set<string>();
  const projects = new Set<string>();
  const digests = new Set<string>();
  let reqLoaded = false;
  let req: CrossProjectRequest | undefined;
  const loadReq = () => {
    if (!reqLoaded) {
      reqLoaded = true;
      req = crossProjectRequest(q, d);
    }
    return req;
  };
  return {
    add(row: RowFields, digest: string, tied = true, decoded?: readonly [string, string, string]) {
      if (forge && q.noLand !== true) {
        if (tied || hasForeignVeto(row)) return d.defer(REASON);
        return;
      }
      const event = row.get("event");
      const found = forge
        ? disjointCrossProject(row, q, d, loadReq(), tied, decoded)
        : q.raw === q.label && (event === "review-round" || event === "self-review")
          ? (() => {
              const project = isolated(row, q.raw, REVIEW_KEYS);
              return project === undefined ? undefined : [project];
            })()
          : undefined;
      if (found === undefined) return d.defer(REASON);
      for (const project of found) projects.add(project);
      if (!forge) digests.add(digest);
      for (const id of recordedCommits(row)) ids.add(id);
    },
    has: (digest: () => string) => digests.size > 0 && digests.has(digest()),
    conflict(): boolean {
      if (projects.size === 0) return false;
      const result = d.shared(ids, projects, q.repo);
      if (result === undefined || (result && forge)) return d.defer(REASON);
      return result;
    },
  };
}

export const foreignEvidence: typeof collectEvidence = collectEvidence;

/** Python's batch_check_present_commits. A partial reply cannot establish absence. */
export function sharedCommit(git: Git, ids: ReadonlySet<string>): boolean | undefined {
  if (!ids.size) return false;
  const requested = [...ids];
  const result = git(
    ["cat-file", "--batch-check=%(objectname) %(objecttype)"],
    Buffer.from(requested.join("\n") + "\n"),
  );
  const lines = result.stdout.split("\n");
  if (result.code !== 0 || lines.pop() !== "" || lines.length !== requested.length)
    return undefined;
  let shared = false;
  for (const [index, id] of requested.entries()) {
    const line = lines[index];
    if (line === id + " commit") shared = true;
    else if (!["missing", "blob", "tree", "tag"].some((kind) => line === id + " " + kind))
      return undefined;
  }
  return shared;
}
