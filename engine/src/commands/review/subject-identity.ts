// Evidence only. The caller owns acquisition, live issue links and admission.
import { pythonRegex } from "../../parity/regex.ts";
import { cleanRef } from "../../projection/clean-ref.ts";
import { complete, derive, type SameItem, type SourceRow } from "../shared/identity-sources.ts";
import { recordedCommits } from "./foreign-rows.ts";
import type { Entry } from "./ledger-read.ts";
import { isDict, pyTruthy, type Aliases, type PyObject } from "./round-adapters.ts";
import * as scope from "./round-scope.ts";

type Base = { branch: string; sha: string; current: boolean; name: string | null };
export type SubjectSnapshot = {
  raw: string;
  requested?: string;
  identity: PyObject;
  // Policy at the adapter's actual base SHA. Never infer this from the head or default branch.
  base?: Base;
  aliases: Aliases;
  fetched: ReadonlySet<string>;
  present: ReadonlySet<string>;
  history: readonly string[];
  /** The adapter's live read names this PR. */
  live?: boolean;
  linked?: ReadonlyMap<number, "same" | "unresolved">;
};

const skip = new Set<unknown>(["gate", "usage", "quota-sample", "identity-correction"]);
const attemptKeys = ["attempt_key", "cycle", "selection", "attempt"];
const parentKeys = ["parent_digest", "parent_row_id", "amendment_of", "amends"];
function first(row: PyObject, keys: string[]) {
  for (const key of keys) {
    const v = row.get(key);
    if (typeof v === "string" && v !== "") return v;
  }
  return undefined;
}
const endpoint = (s: SourceRow) => scope.epKey(...scope.epOf(s));
function verifiedPath(s: SourceRow) {
  const a = s.derivation.authority;
  return a.ok && ["fetch", "live"].includes(a.source.shape);
}
/** `HOST/PATH#N`, when a fetch or live proof names the repository. */
export const provenRef = (s: SourceRow): string | undefined =>
  verifiedPath(s) && s.derivation.item.ok ? `${endpoint(s)}#${s.derivation.item.value}` : undefined;
function checkout(row: PyObject) {
  const id = row.get("ref_identity");
  const proof = isDict(id) ? id.get("proof") : undefined;
  return isDict(proof) ? scope.normEp(first(proof, ["fetch"])) : undefined;
}

type Witness = "project" | "alias" | "fetch" | "path" | "commit" | "history" | "linked";
type Locality = { local: boolean; denyOnly: boolean; witnesses: Witness[] };
function locality(
  q: SubjectSnapshot,
  req: SourceRow,
  row: PyObject,
  source: SourceRow,
  linked: boolean,
): Locality {
  const project = scope.canonProj(source.project, q.aliases);
  const witnesses: Witness[] = [];
  if (linked) witnesses.push("linked");
  if (project !== undefined && project === req.project) {
    witnesses.push(source.project === project ? "project" : "alias");
    return { local: true, denyOnly: false, witnesses };
  }
  const fetch = checkout(row);
  const path = endpoint(source);
  let strong = linked;
  if (fetch !== undefined && q.fetched.has(fetch)) {
    witnesses.push("fetch");
    strong = true;
  } else if (path !== undefined && path === endpoint(req)) {
    witnesses.push("path");
    strong ||= verifiedPath(req) && verifiedPath(source);
  }
  if (recordedCommits(row).some((id) => q.present.has(id))) {
    witnesses.push("commit");
    strong = true;
  }
  if (
    project !== undefined &&
    q.history.some((name) => scope.canonProj(name, q.aliases) === project)
  )
    witnesses.push("history");
  return { local: witnesses.length > 0, denyOnly: witnesses.length > 0 && !strong, witnesses };
}

export function rowSource(row: PyObject, position: number, digest: string): SourceRow {
  const decoded = scope.decodeRow(row);
  if (
    decoded?.[0] === "legacy" &&
    Array.from(decoded[2]).length < 64 &&
    cleanRef(decoded[2]) === decoded[2]
  ) {
    const [, namespace, local_id] = decoded;
    const copy = new Map(row);
    copy.set("ref_identity", scope.asPyRow({ version: 1, kind: "local", namespace, local_id }));
    return derive(copy, () => scope.decodeRow(copy), { position, digest });
  }
  return derive(row, () => decoded, { position, digest });
}

function observe(q: SubjectSnapshot, req: SourceRow, [position, row]: Entry) {
  const digest = scope.rowDigest(row);
  const source = rowSource(row, position, digest);
  const project = scope.canonProj(source.project, q.aliases);
  const [hit, prefix] = scope.directHit(req, source);
  const url = q.raw.includes("://") && (q.raw.includes("?") || q.raw.includes("#"));
  const projected = !hit && url && row.get("ref") === cleanRef(q.raw);
  const linked = q.linked?.get(position);
  const direct = hit || projected || (row.get("event") === "escalate" && row.get("ref") === q.raw);
  const tokens = source.keys.filter((k) => k.startsWith("item:") && req.keys.includes(k));
  if (projected || (hit && prefix)) tokens.push("__prefix__");
  else if (hit && tokens.length === 0)
    tokens.push(...source.keys.filter((k) => k.startsWith("spelling:") && req.keys.includes(k)));
  const evidence = { position, row, digest, source, project, direct, tokens };
  const attempt = first(row, attemptKeys);
  const conflict = pyTruthy(row.get("parent_conflict"));
  const parent = first(row, parentKeys);
  const loc =
    direct || linked !== undefined
      ? locality(q, req, row, source, linked !== undefined)
      : { local: false, denyOnly: false, witnesses: [] };
  return {
    ...evidence,
    prefix: projected || (hit && prefix),
    linked,
    linkedOnly: linked !== undefined && !direct,
    attempt,
    conflict,
    localityConflict: conflict,
    parent,
    ...loc,
  };
}
type Observation = ReturnType<typeof observe>;

// Locality compares witness text across discovery kinds. Keep the tagged keys for cohort proof.
const localityToken = (key: string) => key.slice(key.indexOf(":") + 1);

// Resolve one parent against direct evidence before indexing attempts.
function resolveParents(rows: Observation[]) {
  const parents = new Map<string, Observation | null>();
  const bound = new Set<Observation>();
  for (const r of rows) parents.set(r.digest, parents.has(r.digest) ? null : Object.assign({}, r));
  for (const r of rows) {
    const p = parents.get(r.parent ?? "");
    r.localityConflict ||= p === null;
    if (!p || p.conflict || r.conflict || r.project === undefined || p.project !== r.project)
      continue;
    if ((p.direct || p.linkedOnly) && p.position !== r.position) bound.add(r);
    if (
      !r.local &&
      p.local &&
      parents.get(p.parent ?? "") !== null &&
      p.tokens.some((t) => r.tokens.some((u) => localityToken(t) === localityToken(u)))
    ) {
      r.local = true;
      r.denyOnly = p.denyOnly;
      r.witnesses = p.witnesses;
    }
  }
  return bound;
}
function indexEvidence(rows: Observation[]) {
  const groups = new Map<string, Locality>();
  const key = (r: Observation, t: string, a?: string) =>
    JSON.stringify([r.project, localityToken(t), a]);
  for (const r of rows) {
    if (!r.local || r.localityConflict || r.project === undefined || r.linkedOnly) continue;
    for (const token of r.tokens)
      for (const attempt of new Set([undefined, r.attempt])) {
        const k = key(r, token, attempt);
        const prev = groups.get(k);
        const witnesses = Array.from(new Set([...(prev?.witnesses ?? []), ...r.witnesses]));
        groups.set(k, { local: true, denyOnly: r.denyOnly && (prev?.denyOnly ?? true), witnesses });
      }
  }
  for (const r of rows) {
    if (r.local || r.localityConflict) continue;
    for (const token of r.tokens) {
      const group = groups.get(key(r, token, r.attempt));
      if (!group) continue;
      r.denyOnly = (!r.local || r.denyOnly) && group.denyOnly;
      r.local = true;
      r.witnesses = Array.from(new Set([...r.witnesses, ...group.witnesses]));
    }
  }
}

function matchesSpelling(s: SourceRow, host: string, path: string, item: string, stored: boolean) {
  function fold(value: string) {
    const i = value.indexOf("/");
    if (host === "github.com") return value.toLowerCase();
    return i < 0 ? value : value.slice(0, i).toLowerCase() + value.slice(i);
  }
  const repo = host + "/" + path;
  const bases = [repo, repo + ".git", path].map((v) => v + "#" + item);
  const exact = bases.map(fold);
  const allowed = new Set(exact);
  for (const base of bases) {
    const label = cleanRef(base);
    if (label !== null && label.length < 64) allowed.add(fold(label));
  }
  const labels = s.keys.filter((k) => k.startsWith("spelling:")).map((k) => fold(k.slice(9)));
  return (
    labels.length > 0 &&
    (stored || labels.some((v) => exact.includes(v))) &&
    labels.every((v) => allowed.has(v))
  );
}
function shorthand(s: SourceRow) {
  const d = s.derivation;
  if (
    !verifiedPath(s) ||
    !d.item.ok ||
    d.kind.ok ||
    d.kind.code !== "unverified" ||
    d.kind.safeHint !== undefined
  )
    return false;
  const shapes = d.witnesses.map((w) => w.source.shape);
  const input = shapes.includes("input.hash");
  if (!input && !shapes.includes("legacy.hash")) return false;
  const forbidden = ["web", "flattened", "candidate", "transport", "pr", "short", "local"];
  if (shapes.some((v) => forbidden.some((f) => v.endsWith("." + f)))) return false;
  return (
    d.authority.ok &&
    d.path.ok &&
    matchesSpelling(s, d.authority.value, d.path.value, d.item.value, !input)
  );
}

const numeric = pythonRegex(String.raw`^[1-9][0-9]*\Z`);
const prRoutes = new Set(["pull", "pulls", "pull-requests", "merge_requests"]);
const isLocal = (s: SourceRow) =>
  s.derivation.kind.ok && s.derivation.kind.value === "local" && complete(s.derivation);
const routeKind = (r: string) =>
  r.toLowerCase() === "issues" ? "issue" : prRoutes.has(r.toLowerCase()) ? "pr" : undefined;

function failure(s: SourceRow) {
  const d = s.derivation;
  if (d.kind.ok && d.kind.value === "local") return undefined;
  for (const k of ["authority", "path", "item"] as const) if (!d[k].ok) return k;
  if (scope.routeBad(s)) return "route";
  if (!d.kind.ok && !shorthand(s)) {
    if (!verifiedPath(s)) return "route";
    return d.route.ok ? "kind" : "shorthand";
  }
  return undefined;
}

type Decision = { relation: SameItem; component?: string; reason: string };
const distinct = (reason: string): Decision => ({ relation: "distinct", reason });
const unresolved = (component: string, reason = "missing_proof"): Decision => ({
  relation: "unresolved",
  component,
  reason,
});
const same: Decision = { relation: "same", reason: "verified" };
/** A local plan that the PR may carry, when several match. */
export const tied = unresolved("plan_ref_switch", "label_conflict");
const livePr: Decision = { relation: "same", reason: "live_pr" };
function decide(q: SubjectSnapshot, req: SourceRow, r: Observation, parent: boolean): Decision {
  if (r.linkedOnly)
    return r.linked === "same"
      ? { relation: "same", reason: "linked_issue" }
      : unresolved("linked_issue");
  if (!r.direct && !parent) return distinct("no_candidate");
  const other = req.project !== undefined && r.project !== undefined && req.project !== r.project;
  if (other && !r.local) return distinct("outside_no_locality");
  if (req.project === undefined) return unresolved("project");
  const separated = comparePaths(q, req, r);
  if (separated?.relation === "distinct") return separated;
  if (other) return unresolved("project", "label_conflict");
  if (separated) return separated;
  if (r.prefix) return unresolved("prefix");
  if (r.project === undefined) return unresolved("project");
  return compareProof(q, req, r);
}
const itemOf = (s: SourceRow) => (s.derivation.item.ok ? s.derivation.item.value : undefined);
function compareProof(q: SubjectSnapshot, req: SourceRow, r: Observation) {
  const [reqLocal, rowLocal] = [isLocal(req), isLocal(r.source)];
  if (reqLocal !== rowLocal) {
    const other = reqLocal ? r.source : req;
    const failed =
      cohortFailure(other) === undefined && other.derivation.route.ok ? undefined : failure(other);
    if (failed !== undefined) return unresolved(failed);
    const [left, right] = [itemOf(req), itemOf(r.source)];
    return left !== undefined && right !== undefined && left !== right
      ? distinct("different_identity")
      : unresolved("kind");
  }
  const failed = failure(req) ?? failure(r.source);
  if (failed !== undefined) return unresolved(failed);
  const answer = scope.provenMatch(req, r.source, q.aliases);
  if (answer === "distinct") return distinct("different_identity");
  if (r.denyOnly) return unresolved("project");
  const sameForge = shorthand(req) && shorthand(r.source);
  if (answer === "same" || sameForge || scope.epOf(req)[0] === "github.com") return same;
  // The adapter verified this PR. Outside GitHub a PR row names it even in a mixed cohort.
  const { kind } = r.source.derivation;
  return q.live === true && kind.ok && kind.value === "pr" ? livePr : unresolved("kind");
}

function comparePaths(q: SubjectSnapshot, req: SourceRow, r: Observation) {
  const [a, b] = [endpoint(req), endpoint(r.source)];
  const [left, right] = [itemOf(req), itemOf(r.source)];
  if (a === undefined || b === undefined || left === undefined || right === undefined)
    return undefined;
  const differentHost = scope.epOf(req)[0] !== scope.epOf(r.source)[0];
  const ready = r.project !== undefined && (failure(req) ?? failure(r.source)) === undefined;
  if (ready && (differentHost || left !== right)) return distinct("different_identity");
  if (a === b || differentHost || left !== right) return undefined;
  if (req.project !== r.project && !r.witnesses.includes("commit")) return undefined;
  if ([req, r.source].some((s) => cohortFailure(s) === "contradictory"))
    return unresolved("path", "contradictory");
  return ready && q.fetched.has(a) && q.fetched.has(b)
    ? distinct("independent_remotes")
    : unresolved("path", "move");
}

function cohortMember(req: SourceRow, r: Observation) {
  const [host] = scope.epOf(req);
  const item = req.derivation.item;
  const d = r.source.derivation;
  if (!item.ok || !r.tokens.includes("item:" + item.value)) return false;
  if (r.project === undefined ? endpoint(req) !== endpoint(r.source) : r.project !== req.project)
    return false;
  return (
    (!d.authority.ok || d.authority.value === host) && (!d.item.ok || d.item.value === item.value)
  );
}
// First failure in Python's classify_row order so an early failure cannot taint the cohort.
function cohortFailure(source: SourceRow) {
  const d = source.derivation;
  if (isLocal(source)) return undefined;
  if (!d.project.ok) return d.project.code;
  if (!d.authority.ok) return d.authority.code;
  if (!d.path.ok) return d.path.code;
  if (!d.item.ok) return d.item.code;
  if (!numeric.test(d.item.value)) return "unverified";
  if (!d.route.ok && d.route.code !== "missing") return d.route.code;
  if (!d.kind.ok && d.kind.code !== "unverified") return d.kind.code;
  if (d.route.ok && routeKind(d.route.value) === undefined) return "malformed";
  return scope.routeBad(source) ? "contradictory" : undefined;
}
// An explicit route survives incomplete proof; otherwise only a proven kind joins a non-shared cohort.
function cohortRoute(source: SourceRow) {
  const d = source.derivation;
  if (d.route.ok) return routeKind(d.route.value);
  if (!d.project.ok || !d.authority.ok || !d.path.ok || !d.item.ok || !d.kind.ok) return undefined;
  return d.kind.value === "pr" || d.kind.value === "issue" ? d.kind.value : undefined;
}
function contradiction(req: SourceRow, rows: Observation[], live = false) {
  const shared = scope.epOf(req)[0] === "github.com";
  if (!shared && !shorthand(req)) return false;
  const routes = new Set<string>(live ? ["pr"] : []);
  for (const r of rows) {
    if (!cohortMember(req, r)) continue;
    const d = r.source.derivation;
    const code = cohortFailure(r.source);
    if (code === "contradictory" || code === "ambiguous") return true;
    if (code === "malformed" && d.authority.ok && d.path.ok) return true;
    const route = cohortRoute(r.source);
    if (route !== undefined) routes.add(route);
  }
  return !shared && routes.size > 1;
}

type SubjectClassification = {
  raw: string;
  aliases: Aliases;
  request: SourceRow;
  project: string | undefined;
  verified: string | undefined;
  base: Base | undefined;
  rows: readonly (Observation & Decision)[];
};

/** Keep original positions, digests and rows for exact-run and amendment accounting. */
export function classifySubject(
  q: SubjectSnapshot,
  entries: readonly Entry[],
): SubjectClassification {
  const verified = q.base?.current === true ? scope.canonProj(q.base.name, q.aliases) : undefined;
  const project = scope.canonProj(q.requested, q.aliases) ?? verified;
  const input = scope.asPyRow({ repo: project, ref: cleanRef(q.raw), ref_identity: q.identity });
  const request = derive(input, () => scope.decodeRow(input), { raw: q.raw });
  const observed = entries
    .filter(
      ([, row]) =>
        !skip.has(row.get("event")) && row.get("component") !== "skill:agent-orchestration",
    )
    .map((e) => observe(q, request, e));
  const parents = resolveParents(observed);
  indexEvidence(observed);
  const cohort = contradiction(request, observed, q.live);
  const rows = observed.map((r) => {
    const parent = parents.has(r);
    const decision = decide(q, request, r, parent);
    const comparable =
      decision.reason === "verified" ||
      (decision.component === "kind" && failure(r.source) === undefined);
    const conflict = cohort && comparable;
    return { ...r, ...(conflict ? unresolved("cohort", "contradictory") : decision) };
  });
  return { raw: q.raw, aliases: q.aliases, request, project, verified, base: q.base, rows };
}
