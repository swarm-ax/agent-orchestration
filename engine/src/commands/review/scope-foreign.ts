// Slice 1 (`scope`): exact `NO_CANDIDATE` and `OUTSIDE_NO_LOCALITY` parity
// (`orch_gate_identity_scope.py:581-584`, `orch_gate_identity_refs.py:_candidate_number`).
//
// Route table:
// - Answered:
//   1. `NO_CANDIDATE`: no direct witness (`directHit`, projected URL, or exact `escalate` ref),
//      not plan-overlap eligible on target base, no parent/control/link flags, no contradictory
//      or ambiguous derivation, and (for `implementation`) no `shadow_match` advisory.
//   2. `OUTSIDE_NO_LOCALITY`: foreign-repo row (all events incl. `review-cap`, all shapes incl.
//      `unverified` `item_id === ""`, `linked_issues: null`, len-64/long refs, legacy/local/forge)
//      proven disjoint from target project, `Repo-name` history, checkout fetch remotes/endpoints
//      (mixed GitHub + non-GitHub), and recorded commits, with no `shadow_match` advisory or
//      cross-row parent/locality tie.
// - Defers unchanged: foreign locality or `ctx.locked === true`; `MOVE_HOLD` (same-project or
//   common-commit different `repo_path`); non-GitHub same-repo `issue`/cohort; unresolved
//   same-repo `review-cap` (incl. len-64 `prefix_only`, `PR-N`); parent/control/non-empty link
//   flags; `%`-encoded, non-string, `item`, colliding, or contradictory/ambiguous rows;
//   `implementation` rows needing `shadow_match` advisory or matching same-repo `exact_subject`.
// - Never happens: no Git while `ctx.locked`, no lazy fetch, no writes before defer.
import {
  hasParentLink,
  isRecord,
  parseGithubRemote,
  safeAsciiLabel,
} from "../../host/item-relation.ts";
import { CONTROLS } from "../../host/other-identity.ts";
import { derive, type Decoded, type SourceRow } from "../shared/identity-sources.ts";
import { declaredNames, disjointFrom, recordedCommits, sharedCommit } from "./foreign-rows.ts";
import { inputGit } from "./node-cap-hooks.ts";
import {
  fetchRepositories,
  isDict,
  pythonRegex,
  strip,
  type Aliases,
  type Git,
  type PyJson,
  type PyObject,
} from "./round-adapters.ts";
import { rawClaim } from "./round-claim.ts";
import {
  asPyRow,
  canonProj,
  decodeRow,
  directHit,
  epKey,
  epOf,
  normEp,
  rowDigest,
} from "./round-scope.ts";
import { cleanRef, type ResolvedScopeRef } from "./scope-ref.ts";
import type { ScopeRelationContext, ScopeTarget } from "./scope-related.ts";

const CLEAN = pythonRegex(String.raw`[^A-Za-z0-9._#:-]+`, "g");
const DASH = pythonRegex(String.raw`^-+|-+\Z`, "g");
const URL_EXTRA = pythonRegex("[?#]");
const PARENT_REF_KEYS = ["parent_digest", "parent_row_id", "amendment_of", "amends"] as const;
const sClean = (v: string): string =>
  strip(v).replaceAll(CLEAN, "-").replaceAll(DASH, "").slice(0, 64) || "item";
const isForge = (d: string): boolean =>
  d === "pr" || d === "issue" || d === "unknown" || d === "github";

export const hasControlField = (plain: Record<string, unknown>): boolean =>
  CONTROLS.some((f) => Boolean(plain[f]));
export function noLinkedIssues(plain: Record<string, unknown>): boolean {
  const links = plain.linked_issues;
  return links === undefined || links === null || (Array.isArray(links) && links.length === 0);
}

function containsPercent(value: unknown): boolean {
  if (typeof value === "string") return value.includes("%");
  if (Array.isArray(value)) return value.some(containsPercent);
  return isRecord(value) && Object.values(value).some(containsPercent);
}

/** Normalized `authority/path` fetch remotes; handles mixed GitHub and non-GitHub remotes. */
function readFetchRemotes(git: Git): ReadonlySet<string> | undefined {
  const listed = git(["remote"]);
  if (listed.code !== 0) return undefined;
  const [found, other] = [new Set<string>(), [] as string[]];
  for (const name of listed.text.split("\n")) {
    if (name === "") continue;
    const read = git(["remote", "get-url", "--", name]);
    if (read.code !== 0) return undefined;
    const gh = parseGithubRemote(strip(read.text));
    if (gh !== undefined) found.add(gh);
    else other.push(name);
  }
  if (other.length === 0) return found;
  try {
    for (const [, repo] of fetchRepositories(git, other)) {
      const ep = normEp(repo);
      if (ep !== undefined) found.add(ep);
    }
    return found;
  } catch {
    return undefined;
  }
}

function deriveEntry(entry: PyObject): { decodedRaw: Decoded | undefined; source: SourceRow } {
  const decodedRaw = decodeRow(entry);
  let [target, effective]: [PyObject, Decoded | undefined] = [entry, decodedRaw];
  if (decodedRaw !== undefined && decodedRaw[0] === "legacy" && !entry.has("ref_identity")) {
    const [refVal, repoVal] = [entry.get("ref"), entry.get("repo")];
    if (
      typeof refVal === "string" &&
      typeof repoVal === "string" &&
      cleanRef(refVal) === refVal &&
      Array.from(refVal).length < 64
    ) {
      const copy = new Map<string, PyJson>(entry);
      copy.set(
        "ref_identity",
        new Map<string, PyJson>([
          ["version", 1],
          ["kind", "local"],
          ["namespace", repoVal],
          ["local_id", refVal],
        ]),
      );
      [target, effective] = [copy, decodeRow(copy)];
    }
  }
  return { decodedRaw, source: derive(target, () => effective) };
}

const hasBadDerivation = (d: SourceRow["derivation"]): boolean =>
  [d.project, d.namespace, d.authority, d.path, d.item, d.kind, d.route].some(
    (f) => !f.ok && (f.code === "contradictory" || f.code === "ambiguous"),
  );

function candidateNumber(row: PyObject): string | undefined {
  const f = row.get("ref_identity");
  if (row.has("ref_identity") && (!isDict(f) || f.get("external") !== "unverified")) {
    const id = isDict(f) ? f.get("item_id") : undefined;
    return typeof id === "string" && id !== "" ? id : undefined;
  }
  const lbl = isDict(f) ? f.get("local_id") : row.get("ref");
  const cl = typeof lbl === "string" ? rawClaim(lbl) : undefined;
  return cl !== undefined && cl[2] !== "" ? cl[2] : undefined;
}

function compareLocal(
  a: Decoded,
  b: Decoded,
  aliases: Aliases,
): "same" | "distinct" | "unresolved" {
  if ((aliases.get(a[1]) ?? a[1]) !== (aliases.get(b[1]) ?? b[1])) return "distinct";
  if (a[2] === b[2]) return "same";
  if ((cleanRef(a[2]) ?? "item") === (cleanRef(b[2]) ?? "item")) return "unresolved";
  if (a[0] === b[0]) return "distinct";
  const [leg, locItem] = a[0] === "legacy" ? [a, b] : [b, a];
  return leg[2] === (cleanRef(locItem[2]) ?? "item") ? "unresolved" : "distinct";
}

function compareRefs(
  a: Decoded | undefined,
  b: Decoded | undefined,
  aliases: Aliases,
): "same" | "distinct" | "unresolved" {
  if (!a || !b || a[0] === "claim" || b[0] === "claim") return "unresolved";
  if (a[1] === b[1] && a[2] === b[2] && isForge(a[0]) && isForge(b[0])) {
    if (a[1].startsWith("github.com/") || a[0] === "github" || b[0] === "github") return "same";
    if (a[0] === "unknown" || b[0] === "unknown") return "unresolved";
  }
  if (a[0] === b[0] && a[1] === b[1] && a[2] === b[2]) return "same";
  const loc = (d: string) => d === "local" || d === "legacy";
  return loc(a[0]) && loc(b[0]) ? compareLocal(a, b, aliases) : "distinct";
}

type FetchStatus =
  | { readonly kind: "none" }
  | { readonly kind: "ep"; readonly ep: string }
  | { readonly kind: "uncertain" };

function proofFetchStatus(entry: PyObject): FetchStatus {
  const id = entry.get("ref_identity");
  const proof = isDict(id) ? id.get("proof") : undefined;
  const fetch = isDict(proof) ? proof.get("fetch") : undefined;
  if (fetch === undefined || fetch === null) return { kind: "none" };
  if (typeof fetch !== "string") return { kind: "uncertain" };
  if (strip(fetch) === "") return { kind: "none" };
  const ep = normEp(fetch);
  return ep !== undefined ? { kind: "ep", ep } : { kind: "uncertain" };
}

function targetCollides(label: string, id: unknown, raw: string, row: ScopeTarget): boolean {
  const [cleanRaw, cleanLabel] = [cleanRef(raw), cleanRef(label)];
  if (
    label === raw ||
    cleanLabel === row.ref ||
    cleanLabel === cleanRaw ||
    cleanLabel === cleanRef(row.ref)
  )
    return true;
  return (
    isRecord(id) &&
    typeof id.local_id === "string" &&
    (id.local_id === raw || cleanRef(id.local_id) === row.ref)
  );
}

function hasDirectWitness(
  reqSrc: SourceRow,
  raw: string,
  projectedUrl: string | undefined,
  candSrc: SourceRow,
  entry: PyObject,
): boolean {
  if (directHit(reqSrc, candSrc)[0]) return true;
  const rawRef = entry.get("ref");
  return (
    typeof rawRef === "string" &&
    ((projectedUrl !== undefined && rawRef === projectedUrl) ||
      (entry.get("event") === "escalate" && rawRef === raw))
  );
}

function safeShape(plain: Record<string, unknown>, raw: string, row: ScopeTarget): boolean {
  if (hasParentLink(plain) || hasControlField(plain) || !noLinkedIssues(plain)) return false;
  if (containsPercent(plain.ref) || containsPercent(plain.ref_identity)) return false;
  const [repoVal, label] = [plain.repo, plain.ref];
  if (repoVal !== undefined && repoVal !== null && typeof repoVal !== "string") return false;
  if (label !== undefined && label !== null) {
    if (typeof label !== "string") return false;
    if (strip(label) !== "" && (!safeAsciiLabel(label) || label.toLowerCase() === "item"))
      return false;
  }
  return !targetCollides(typeof label === "string" ? label : "", plain.ref_identity, raw, row);
}

function safeNoCandidate(
  entry: PyObject,
  plain: Record<string, unknown>,
  row: ScopeTarget,
): boolean {
  if (typeof plain.ref === "string" && Array.from(plain.ref).length === 64) return false;
  if (!entry.has("ref_identity") && entry.has("ref_shadow")) return false;
  if (Array.isArray(plain.findings) && plain.findings.length > 0) return false;
  const commits = recordedCommits(entry);
  return !commits.includes(row.base ?? "") && !commits.includes(row.head ?? "");
}

type LocalityState = {
  readonly row: ScopeTarget;
  readonly aliases: Aliases;
  readonly resolvedProject: string | undefined;
  readonly reqEp: string | undefined;
  readonly git: Git;
  readonly absent: Set<string>;
  readonly disjointHistory: (project: string) => boolean;
  readonly fetchRemotes: () => ReadonlySet<string> | undefined;
};

function endpointsDisjoint(s: LocalityState, entry: PyObject, candSrc: SourceRow): boolean {
  const [candEp, candCheckout] = [epKey(...epOf(candSrc)), proofFetchStatus(entry)];
  if (candCheckout.kind === "uncertain") return false;
  if (candEp !== undefined && s.reqEp !== undefined && candEp === s.reqEp) return false;
  if (candCheckout.kind === "none" && candEp === undefined) return true;
  const remotes = s.fetchRemotes();
  return (
    remotes !== undefined &&
    (candCheckout.kind === "none" || !remotes.has(candCheckout.ep)) &&
    (candEp === undefined || !remotes.has(candEp))
  );
}

function commitsDisjoint(s: LocalityState, entry: PyObject): boolean {
  const commits = new Set(recordedCommits(entry));
  if (commits.has(s.row.base ?? "") || commits.has(s.row.head ?? "")) return false;
  for (const sha of commits) if (s.absent.has(sha)) commits.delete(sha);
  if (sharedCommit(s.git, commits) !== false) return false;
  for (const sha of commits) s.absent.add(sha);
  return true;
}

function checkOutsideNoLocality(
  s: LocalityState,
  entry: PyObject,
  plain: Record<string, unknown>,
  candSrc: SourceRow,
): string | undefined {
  if (s.resolvedProject === undefined) return undefined;
  const [label, candProj] = [plain.ref, plain.repo];
  if (!safeAsciiLabel(label) || strip(label) === "" || typeof candProj !== "string")
    return undefined;
  const candCanon = canonProj(candProj, s.aliases);
  if (candCanon === undefined || candCanon === s.resolvedProject || !s.disjointHistory(candProj))
    return undefined;
  const id = entry.get("ref_identity");
  const ns =
    isDict(id) && typeof id.get("namespace") === "string"
      ? (id.get("namespace") as string)
      : undefined;
  if (ns !== undefined && !s.disjointHistory(ns)) return undefined;
  return endpointsDisjoint(s, entry, candSrc) && commitsDisjoint(s, entry) ? candCanon : undefined;
}

export interface ForeignScope {
  observe(entry: PyObject): void;
  ignore(entry: PyObject, plain: Record<string, unknown>, canSkipPlan: boolean): boolean;
  settled(): boolean;
}

export function createForeignScope(
  row: ScopeTarget,
  raw: string,
  r: ResolvedScopeRef,
  aliases: Aliases,
  ctx: ScopeRelationContext,
  remoteGit: () => Git,
): ForeignScope {
  const reqMap = new Map<string, PyJson>([
    ["repo", row.repo],
    ["ref", cleanRef(raw) ?? "item"],
    ["ref_identity", asPyRow(r.identity)],
  ]);
  const reqDec = decodeRow(reqMap);
  const reqSrc = derive(reqMap, () => reqDec, { raw });
  const resolvedProject = canonProj(row.repo, aliases);
  const projectedUrl = raw.includes("://") && URL_EXTRA.test(raw) ? sClean(raw) : undefined;
  const git = inputGit(ctx.where.cwd, ctx.where.env);
  const [absent, ignoredProjects, cleared] = [
    new Set<string>(),
    new Set<string>(),
    new Set<PyObject>(),
  ];
  const ignoredRows: PyObject[] = [];
  const parents: { parent: string; conflict: boolean; entry: PyObject }[] = [];
  const foreignTies: { canon: string; entry: PyObject }[] = [];
  let history: readonly string[] | undefined;
  let [remotesRead, remotesCache]: [boolean, ReadonlySet<string> | undefined] = [false, undefined];
  const locality: LocalityState = {
    row,
    aliases,
    resolvedProject,
    reqEp: epKey(...epOf(reqSrc)),
    git,
    absent,
    disjointHistory: (project) =>
      disjointFrom(
        project,
        row.repo,
        aliases,
        () => (history ??= declaredNames(ctx.where.cwd, git)),
      ),
    fetchRemotes: () => {
      if (ctx.locked === true) return undefined;
      if (!remotesRead) [remotesRead, remotesCache] = [true, readFetchRemotes(remoteGit())];
      return remotesCache;
    },
  };
  return {
    observe(entry) {
      const conflict = Boolean(entry.get("parent_conflict"));
      const parent = PARENT_REF_KEYS.map((k) => entry.get(k)).find(
        (v): v is string => typeof v === "string" && v !== "",
      );
      if (conflict || parent !== undefined) parents.push({ parent: parent ?? "", conflict, entry });
      const repoVal = entry.get("repo");
      const candCanon =
        resolvedProject !== undefined && typeof repoVal === "string"
          ? canonProj(repoVal, aliases)
          : undefined;
      if (
        candCanon !== undefined &&
        candCanon !== resolvedProject &&
        (recordedCommits(entry).length > 0 || proofFetchStatus(entry).kind !== "none")
      )
        foreignTies.push({ canon: candCanon, entry });
    },
    ignore(entry, plain, canSkipPlan) {
      if (!safeShape(plain, raw, row)) return false;
      const { decodedRaw, source: candSrc } = deriveEntry(entry);
      if (hasBadDerivation(candSrc.derivation)) return false;
      if (entry.get("event") === "implementation") {
        const ans = compareRefs(decodedRaw, reqDec, aliases);
        if (
          ans === "same" ||
          (ans === "unresolved" && r.itemId !== "" && candidateNumber(entry) === r.itemId)
        )
          return false;
      }
      if (
        !hasDirectWitness(reqSrc, raw, projectedUrl, candSrc, entry) &&
        safeNoCandidate(entry, plain, row)
      ) {
        if (!canSkipPlan) return false;
        cleared.add(entry);
        return true;
      }
      if (ctx.locked === true) return false;
      const foreignCanon = checkOutsideNoLocality(locality, entry, plain, candSrc);
      if (foreignCanon === undefined) return false;
      ignoredProjects.add(foreignCanon);
      ignoredRows.push(entry);
      cleared.add(entry);
      return true;
    },
    settled() {
      if (ignoredProjects.size === 0) return true;
      if (parents.length > 0) {
        const digests = new Set(ignoredRows.map(rowDigest));
        for (const item of parents)
          if (
            !cleared.has(item.entry) &&
            (item.conflict || (item.parent !== "" && digests.has(item.parent)))
          )
            return false;
      }
      for (const tie of foreignTies) {
        if (
          !cleared.has(tie.entry) &&
          ignoredProjects.has(tie.canon) &&
          hasDirectWitness(reqSrc, raw, projectedUrl, deriveEntry(tie.entry).source, tie.entry)
        )
          return false;
      }
      return true;
    },
  };
}
