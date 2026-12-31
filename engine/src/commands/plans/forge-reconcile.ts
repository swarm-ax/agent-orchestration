// `reconcile_issue_signatures` (orch_item_refs.py): live open and closed signature issues
// written into the shared forge cache.
import { validSignature } from "../../backlog/distinct.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { isList } from "../landing/forge/py-json.ts";
import type { PyJson, PyObject } from "../landing/forge/py-json.ts";
import { pyTruthy } from "../landing/forge/py-value.ts";
import { admitCache, lockedStamp, type Instant } from "./forge-cache.ts";
import { cachePath, updateCache } from "./forge-file.ts";
import {
  graphql,
  map,
  merged,
  priorityFields,
  type ForgeContext,
  type ForgeOptions,
} from "./forge-gh.ts";

const SIGNATURE_MARKER = pythonRegex(
  String.raw`<!--\s*orch:friction-signature\s+([^\s]+)\s*-->`,
  "g",
);
const OPEN_ISSUES_QUERY = `query($owner:String!,$name:String!,$cursor:String) {
  repository(owner:$owner,name:$name) {
    issues(first:100,states:OPEN,after:$cursor) {
      nodes { number issueState:state createdAt body }
      pageInfo { hasNextPage endCursor }
    }
  }
}`;
const SEARCH_FIELD = `search(type:ISSUE,query:$search,first:100,after:$searchCursor) {
    nodes { ... on Issue { number issueState:state createdAt closedAt body } }
    pageInfo { hasNextPage endCursor }
  }`;
const COMBINED_QUERY = `${OPEN_ISSUES_QUERY.replace(
  "$cursor:String)",
  "$cursor:String,$search:String!,$searchCursor:String)",
).slice(0, -1)}${SEARCH_FIELD}\n}`;
const SEARCH_QUERY = `query($owner:String!,$name:String!,$search:String!,$searchCursor:String) {
  repository(owner:$owner,name:$name) { __typename }
  ${SEARCH_FIELD}\n}`;

function signatures(body: string): PyJson[] {
  const found = [...body.matchAll(SIGNATURE_MARKER)].map((match) => match[1]);
  return [...new Set(found.filter(validSignature))].sort().map((s): PyJson => s);
}

interface Issue {
  key: string;
  body: string;
  node: PyObject;
}
function issueOf(value: PyJson): Issue | undefined {
  const node = map(value);
  const n = node.get("number");
  const body = node.get("body");
  if (typeof n !== "number" || !(n > 0 && n < 2 ** 31) || typeof body !== "string")
    return undefined;
  return { key: String(n), body, node };
}

/** One connection page: its nodes and the next cursor; `undefined` when it cannot be read. */
function pageOf(
  value: PyJson | undefined,
): { nodes: readonly PyJson[]; more: boolean; cursor: PyJson | undefined } | undefined {
  const page = map(value);
  const nodes = page.get("nodes");
  const info = map(page.get("pageInfo"));
  const more = info.get("hasNextPage");
  if (!isList(nodes) || typeof more !== "boolean") return undefined;
  return { nodes, more, cursor: info.get("endCursor") };
}

/** `_open_issues`: open issues, plus closed ones with a signature since `oldest`. */
function openIssues(
  ctx: ForgeContext,
  options: ForgeOptions,
  repo: string,
  oldest: string | undefined,
): { issues: Map<string, PyObject>; searched: boolean } | undefined {
  const issues = new Map<string, PyObject>();
  const since = oldest !== undefined && oldest !== "";
  const search = since
    ? `search=repo:${repo} is:issue is:closed in:body "orch:friction-signature" closed:>=${oldest}`
    : undefined;
  const cursors = new Set<string>();
  let variables: string[] = [];
  let searchPage: PyJson | undefined;
  for (;;) {
    const combined = search !== undefined && variables.length === 0;
    const query = combined ? COMBINED_QUERY : OPEN_ISSUES_QUERY;
    const extra = combined ? ["-f", search] : [];
    const response = graphql(ctx, options, repo, query, [...variables, ...extra], {
      strict: true,
      combined,
    });
    if (combined) searchPage = response.get("search");
    const page = pageOf(response.get("issues"));
    if (page === undefined) return undefined;
    for (const value of page.nodes) {
      const issue = issueOf(value);
      if (issue === undefined) return undefined;
      issues.set(
        issue.key,
        new Map<string, PyJson>([
          ["state", "open"],
          ["created_at", issue.node.get("createdAt") ?? null],
          ["signatures", signatures(issue.body)],
          ["priority_fields", priorityFields(issue.body)],
        ]),
      );
    }
    if (!page.more) break;
    if (typeof page.cursor !== "string" || !page.cursor || cursors.has(page.cursor))
      return undefined;
    cursors.add(page.cursor);
    variables = ["-f", `cursor=${page.cursor}`];
  }
  if (search === undefined) return { issues, searched: true };
  const closed = closedIssues(ctx, options, repo, search, searchPage, issues);
  if (closed === undefined) return { issues, searched: false };
  return { issues: merged(issues, closed), searched: true };
}

/** Closed signature issues absent from `open`, from the first search page on; `undefined` when
 * the search cannot be read whole. */
function closedIssues(
  ctx: ForgeContext,
  options: ForgeOptions,
  repo: string,
  search: string,
  first: PyJson | undefined,
  open: ReadonlyMap<string, PyObject>,
): Map<string, PyObject> | undefined {
  const closed = new Map<string, PyObject>();
  const cursors = new Set<string>();
  let searchPage = first;
  for (;;) {
    const page = pageOf(searchPage);
    if (page === undefined) return undefined;
    for (const value of page.nodes) {
      const issue = issueOf(value);
      if (issue === undefined || issue.node.get("issueState") !== "CLOSED") return undefined;
      const found = signatures(issue.body);
      if (found.length === 0 || open.has(issue.key)) continue;
      closed.set(
        issue.key,
        new Map<string, PyJson>([
          ["state", "closed"],
          ["created_at", issue.node.get("createdAt") ?? null],
          ["closed_at", issue.node.get("closedAt") ?? null],
          ["signatures", found],
        ]),
      );
    }
    if (!page.more) return closed;
    if (typeof page.cursor !== "string" || !page.cursor || cursors.has(page.cursor))
      return undefined;
    cursors.add(page.cursor);
    const after = ["-f", search, "-f", `searchCursor=${page.cursor}`];
    searchPage = graphql(ctx, options, repo, SEARCH_QUERY, after, { strict: true }).get("search");
  }
}

/** One repository's entries after a reconciliation that saw `issues`. */
function reconciled(
  old: PyObject,
  issues: ReadonlyMap<string, PyObject>,
  unverified: boolean | undefined,
  now: Instant,
): Map<string, PyJson> {
  const existing = merged(old);
  if (unverified !== undefined)
    existing.forEach((entry, n) => {
      if (map(entry).get("state") === "closed")
        existing.set(n, merged(map(entry), new Map([["signature_unverified", unverified]])));
    });
  const newer = new Set<string>();
  existing.forEach((entry, n) => {
    if ((lockedStamp(entry) ?? -Infinity) > now.micros) newer.add(n);
  });
  existing.forEach((entry, n) => {
    const known = map(entry);
    if (newer.has(n) || issues.has(n) || known.get("state") !== "open") return;
    if (pyTruthy(known.get("signatures")))
      existing.set(
        n,
        new Map([
          ["state", "closed"],
          ["ts", now.iso],
        ]),
      );
  });
  issues.forEach((entry, n) => {
    if (!newer.has(n) && (existing.has(n) || pyTruthy(entry.get("signatures"))))
      existing.set(n, merged(entry, new Map([["ts", now.iso]])));
  });
  return existing;
}

/** What the signature queries saw, before anything is written. */
export interface SignatureRead {
  incomplete: Set<string>;
  seen: [string, Map<string, PyObject>, boolean][];
}

/** The forge half of `reconcile_issue_signatures`: the cache is admitted, then every repository is
 * read. Every defer it raises precedes any write. */
export function readIssueSignatures(
  ctx: ForgeContext,
  options: ForgeOptions,
  repos: Iterable<string>,
  oldest?: string,
): SignatureRead {
  const incomplete = new Set<string>();
  const seen: [string, Map<string, PyObject>, boolean][] = [];
  const wanted = new Set(repos);
  if (wanted.size > 0) admitCache(cachePath(ctx), wanted);
  for (const repo of [...wanted].sort()) {
    const found = openIssues(ctx, options, repo, oldest);
    if (found === undefined) {
      incomplete.add(`forge reconciliation incomplete for ${repo}`);
      continue;
    }
    if (!found.searched)
      incomplete.add(
        `closed issue search unavailable for ${repo}; run orch.py board --reconcile --forge-repo ${repo}`,
      );
    seen.push([repo, found.issues, found.searched]);
  }
  return { incomplete, seen };
}

/** Apply the open-issue observations used by board's preference-driven reconciliation. */
export function mergeOpenIssueSignatures(
  cache: PyObject,
  seen: SignatureRead["seen"],
  now: Instant,
): PyObject {
  const next = merged(cache);
  for (const [repo, issues] of seen) {
    const entries = reconciled(map(next.get(repo)), issues, undefined, now);
    if (entries.size > 0 || next.has(repo)) next.set(repo, entries);
  }
  return next;
}

/** One locked write of what was read. Returns the notes for what could not be reconciled. */
export function writeIssueSignatures(
  ctx: ForgeContext,
  { incomplete, seen }: SignatureRead,
  now: Instant,
  oldest?: string,
): Set<string> {
  if (seen.length === 0) return incomplete;
  const path = cachePath(ctx);
  let unwritten = seen.map(([repo]) => repo);
  const stored = updateCache(
    path,
    () => undefined,
    (latest) => {
      const cache = merged(latest);
      const changed: string[] = [];
      for (const [repo, issues, searched] of seen) {
        const since = oldest !== undefined && oldest !== "";
        const unverified = since ? !searched : undefined;
        const next = reconciled(map(cache.get(repo)), issues, unverified, now);
        if (next.size === 0 && !cache.has(repo)) continue;
        cache.set(repo, next);
        changed.push(repo);
      }
      unwritten = changed;
      return changed.length > 0 ? cache : undefined;
    },
  );
  // Python's per-repository `except OSError`.
  if (!stored)
    for (const repo of unwritten) incomplete.add(`forge reconciliation incomplete for ${repo}`);
  return incomplete;
}
