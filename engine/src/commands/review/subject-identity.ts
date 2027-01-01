// Evidence only. The caller owns acquisition, live issue links and admission.
import { cleanRef } from "../../projection/clean-ref.ts";
import { derive, type SameItem, type SourceRow } from "../shared/identity-sources.ts";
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

function observe(q: SubjectSnapshot, req: SourceRow, [position, row]: Entry) {
  const digest = scope.rowDigest(row);
  const source = derive(row, () => scope.decodeRow(row), { position, digest });
  const project = scope.canonProj(source.project, q.aliases);
  const [hit, prefix] = scope.directHit(req, source);
  const url = q.raw.includes("://") && (q.raw.includes("?") || q.raw.includes("#"));
  const projected = !hit && url && row.get("ref") === cleanRef(q.raw);
  const linked = q.linked?.get(position);
  const direct = hit || projected || (row.get("event") === "escalate" && row.get("ref") === q.raw);
  const tokens = source.keys.filter((k) => k.startsWith("item:") && req.keys.includes(k));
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
    parent,
    ...loc,
  };
}
type Observation = ReturnType<typeof observe>;

// Only direct evidence can be inherited. A second hop would bridge unrelated attempts.
function indexEvidence(rows: Observation[]) {
  const groups = new Map<string, Locality>();
  const parents = new Map<string, Observation | null>();
  const key = (r: Observation, t: string, a?: string) => JSON.stringify([r.project, t, a]);
  for (const r of rows) {
    parents.set(r.digest, parents.has(r.digest) ? null : { ...r });
    if (!r.local || r.conflict || r.project === undefined || r.linkedOnly) continue;
    for (const token of r.tokens)
      for (const attempt of new Set([undefined, r.attempt])) {
        const k = key(r, token, attempt);
        const prev = groups.get(k);
        const witnesses = Array.from(new Set([...(prev?.witnesses ?? []), ...r.witnesses]));
        groups.set(k, { local: true, denyOnly: r.denyOnly && (prev?.denyOnly ?? true), witnesses });
      }
  }
  return (r: Observation) => {
    if (r.conflict || r.project === undefined) return false;
    const p = parents.get(r.parent ?? "");
    const parent = p && !p.conflict && p.project === r.project && p.direct ? p : undefined;
    if (!r.local) {
      const inherited =
        parent?.local === true && parent.tokens.some((t) => r.tokens.includes(t))
          ? parent
          : r.tokens.map((t) => groups.get(key(r, t, r.attempt))).find((g) => g !== undefined);
      if (inherited) {
        r.local = true;
        r.denyOnly = inherited.denyOnly;
        r.witnesses = inherited.witnesses;
      }
    }
    return parent !== undefined;
  };
}

function shorthand(s: SourceRow) {
  const d = s.derivation;
  return (
    verifiedPath(s) &&
    d.item.ok &&
    !d.kind.ok &&
    d.kind.code === "unverified" &&
    d.kind.safeHint === undefined &&
    s.keys.includes("spelling:" + endpoint(s) + "#" + d.item.value)
  );
}
function failure(s: SourceRow) {
  const d = s.derivation;
  if (d.kind.ok && d.kind.value === "local") return undefined;
  for (const k of ["authority", "path", "item"] as const) if (!d[k].ok) return k;
  if (scope.routeBad(s)) return "route";
  if (!d.kind.ok && !shorthand(s)) return verifiedPath(s) ? "kind" : "route";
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
function decide(q: SubjectSnapshot, req: SourceRow, r: Observation, parent: boolean): Decision {
  if (r.linkedOnly)
    return r.linked === "same"
      ? { relation: "same", reason: "linked_issue" }
      : unresolved("linked_issue");
  if (!r.direct && !parent) return distinct("no_candidate");
  const other = req.project !== undefined && r.project !== undefined && req.project !== r.project;
  if (other && !r.local) return distinct("outside_no_locality");
  if (req.project === undefined || r.project === undefined) return unresolved("project");
  const separated = comparePaths(q, req, r.source);
  if (separated?.relation === "distinct") return separated;
  if (other) return unresolved("project", "label_conflict");
  if (separated) return separated;
  if (r.prefix) return unresolved("prefix");
  return compareProof(q, req, r);
}
function compareProof(q: SubjectSnapshot, req: SourceRow, r: Observation) {
  const failed = failure(req) ?? failure(r.source);
  if (failed !== undefined) return unresolved(failed);
  const answer = scope.provenMatch(req, r.source, q.aliases);
  if (answer === "distinct") return distinct("different_identity");
  if (r.denyOnly) return unresolved("project");
  if (answer === "same" || (shorthand(req) && shorthand(r.source))) return same;
  return unresolved("kind");
}

function comparePaths(q: SubjectSnapshot, req: SourceRow, source: SourceRow) {
  const [a, b] = [endpoint(req), endpoint(source)];
  if (a === undefined || b === undefined) return undefined;
  const left = req.derivation.item;
  const right = source.derivation.item;
  const differentHost = scope.epOf(req)[0] !== scope.epOf(source)[0];
  if (
    failure(req) === undefined &&
    failure(source) === undefined &&
    left.ok &&
    right.ok &&
    (differentHost || left.value !== right.value)
  )
    return distinct("different_identity");
  if (a === b || differentHost) return undefined;
  return q.fetched.has(a) && q.fetched.has(b)
    ? distinct("independent_remotes")
    : unresolved("path", "move");
}

/** Keep original positions, digests and rows for exact-run and amendment accounting. */
export function classifySubject(
  q: SubjectSnapshot,
  entries: readonly Entry[],
): {
  request: SourceRow;
  project: string | undefined;
  verified: string | undefined;
  base: Base | undefined;
  rows: readonly (Observation & Decision)[];
} {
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
  const inherit = indexEvidence(observed);
  const cohort = observed.some((r) => {
    const item = r.source.derivation.item;
    return (
      r.project === project && r.tokens.length > 0 && !item.ok && item.code === "contradictory"
    );
  });
  const shared = scope.epOf(request)[0] === "github.com" || shorthand(request);
  const rows = observed.map((r) => {
    const parent = inherit(r);
    const decision = decide(q, request, r, parent);
    const conflict = cohort && shared && decision.reason === "verified";
    return { ...r, ...(conflict ? unresolved("cohort", "contradictory") : decision) };
  });
  return { request, project, verified, base: q.base, rows };
}
