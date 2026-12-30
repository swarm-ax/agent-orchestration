// One GraphQL read of a PR's queue state (orch_landing `_status_snapshot`), its closing issue
// references (`github_closing_issues`) and its check rollup (`_check_contexts`). Every query is
// byte for byte the one Python sends.
import { pythonRegex } from "../../../parity/regex.ts";
import { pyInt } from "../../review/report-text.ts";
import { baseTipOidFromGraphql, policyBlobOidFromGraphql } from "./blobs.ts";
import {
  DupKeyError,
  LandingInvariant,
  JsonDecodeError,
  LandingRetry,
  PyKeyError,
  PyOSError,
  PyTypeError,
  PyValueError,
  SubprocessError,
  UnknownRequiredChecks,
} from "./errors.ts";
import { graphql } from "./gh.ts";
import type { GhContext, GhOptions, Variables } from "./gh.ts";
import { isDict, isList } from "./py-json.ts";
import type { PyJson, PyObject } from "./py-json.ts";
import {
  at,
  keyRepr,
  dictGet,
  iterate,
  nextCursor,
  pyEq,
  pyStr,
  pyTruthy,
  sortedText,
} from "./py-value.ts";
import { decimalDigits } from "./unicode-decimal.ts";

// `_TARGET` (`re.ASCII`, so `\w` is `[a-zA-Z0-9_]`), matched in full.
export const TARGET = pythonRegex(
  String.raw`^([a-zA-Z0-9][a-zA-Z0-9.-]*)/([a-zA-Z0-9_.-]+/[a-zA-Z0-9_.-]+)#([1-9][0-9]*)\Z`,
);
const DIGITS = pythonRegex(String.raw`^[0-9]+\Z`);
const CLOSING_QUERY = `
        query($owner:String!, $name:String!, $number:Int!, $cursor:String) {
          repository(owner:$owner, name:$name) {
            pullRequest(number:$number) {
              headRefOid baseRefName
              closingIssuesReferences(first:100, after:$cursor) {
                nodes { number repository { nameWithOwner } }
                pageInfo { endCursor hasNextPage }
              }
            }
          }
        }`;
/** What `github_closing_issues` and `github_landing_state` turn into their access error (no step
 * here can raise the `AttributeError` Python also lists). */
export const unreadable = (error: unknown): boolean =>
  error instanceof PyOSError ||
  error instanceof SubprocessError ||
  error instanceof PyKeyError ||
  error instanceof PyTypeError ||
  error instanceof JsonDecodeError ||
  error instanceof DupKeyError;

/** `{host}/{nameWithOwner}#{number}` for each closing reference node, as Python formats them. */
const issueRefs = (host: string, nodes: readonly PyJson[]): string[] =>
  nodes.map(
    (node) =>
      `${host}/${pyStr(at(at(node, "repository"), "nameWithOwner"))}#${pyStr(at(node, "number"))}`,
  );

/** `int(number)` for the digits a caller passes (`pyStr` defers past 2**53). */
export function intOf(number: string): number {
  if (DIGITS.test(number)) return Number(number);
  const value = pyInt(decimalDigits(number));
  if (value === undefined)
    throw new PyValueError(`invalid literal for int() with base 10: ${keyRepr(number)}`);
  return value;
}

interface ClosingPage {
  refs: string[];
  next: boolean;
  cursor: PyJson | undefined;
}

/** A `closingIssuesReferences` connection: its refs, whether a page follows, and the cursor. */
export function closingLinks(host: string, links: PyJson): ClosingPage {
  const page = isDict(links) ? links.get("pageInfo") : null;
  if (!isDict(page) || typeof page.get("hasNextPage") !== "boolean")
    throw new PyValueError("GitHub returned incomplete closing reference pagination");
  const refs = issueRefs(host, iterate(at(links, "nodes")));
  return { refs, next: page.get("hasNextPage") === true, cursor: page.get("endCursor") };
}

/** One page of closing references, read at the exact head and base ref. */
function closingPage(
  ctx: GhContext,
  host: string,
  variables: Variables,
  expected: readonly [PyJson | undefined, PyJson | undefined],
  options: GhOptions,
): ClosingPage {
  const data = graphql(ctx, host, CLOSING_QUERY, variables, options);
  const pull = at(at(data, "repository"), "pullRequest");
  if (!pyEq(at(pull, "headRefOid"), expected[0]) || !pyEq(at(pull, "baseRefName"), expected[1]))
    throw new LandingRetry("forge range changed before execution");
  return closingLinks(host, at(pull, "closingIssuesReferences"));
}

/** `github_closing_issues`: the sorted closing references of a PR at an exact head and base ref. */
export function githubClosingIssues(
  ctx: GhContext,
  target: string,
  expectedHead: PyJson | undefined,
  expectedBaseRef: PyJson | undefined,
  options: GhOptions = {},
): string[] {
  const [, host = "", slug = "", number = ""] = TARGET.exec(target) ?? [];
  if (host === "") throw new PyValueError("pass a GitHub target as HOST/OWNER/REPO#NUMBER");
  const [owner = "", name = ""] = slug.split("/");
  const first: Variables = [
    ["owner", owner],
    ["name", name],
    ["number", intOf(number)],
  ];
  const issues: string[] = [];
  const cursors: PyJson[] = [];
  let variables = first;
  try {
    for (;;) {
      const page = closingPage(ctx, host, variables, [expectedHead, expectedBaseRef], options);
      for (const ref of page.refs) issues.push(ref);
      if (!page.next) return sortedText(new Set(issues));
      const invalid = "GitHub returned an invalid closing reference cursor";
      variables = [...first, ["cursor", nextCursor(page.cursor, cursors, invalid)]];
    }
  } catch (error) {
    if (unreadable(error))
      throw new PyValueError("check GitHub access to PR status and closing references");
    throw error;
  }
}

/** The `_status_snapshot` query for its two switches, as Python's `%` fills it in. */
function snapshotQuery(includeChecks: boolean, policy: boolean): string {
  const blobFields = policy
    ? `baseRef: ref(qualifiedName:$baseRefQual) { target { oid } }
            orchestrationBlob: object(expression:$orchExpr) { __typename oid }
            agentsBlob: object(expression:$agentsExpr) { __typename oid }`
    : "";
  const issuesField = policy
    ? "closingIssuesReferences(first:100) { nodes { number repository { nameWithOwner } } pageInfo { endCursor hasNextPage } }"
    : "";
  const rollup = includeChecks
    ? `
              commits(last:1) { nodes { commit { oid statusCheckRollup {
                contexts(first:100, after:$cursor) { pageInfo { endCursor hasNextPage } nodes {
                  ... on CheckRun { name conclusion isRequired(pullRequestNumber:$number) }
                  ... on StatusContext { context state isRequired(pullRequestNumber:$number) }
                } }
              } } } }`
    : "";
  const cursorParameter = includeChecks ? ", $cursor:String" : "";
  const blobParams = policy ? ", $baseRefQual:String!, $orchExpr:String!, $agentsExpr:String!" : "";
  return `
        query($owner:String!, $name:String!, $number:Int!${cursorParameter}${blobParams}) {
          repository(owner:$owner, name:$name) {
            ${blobFields}
            pullRequest(number:$number) {
              headRefOid baseRefName merged mergeCommit { oid } mergeQueueEntry { id enqueuedAt } mergeStateStatus
              ${issuesField}
              ${rollup}
              timelineItems(last:1, itemTypes:[REMOVED_FROM_MERGE_QUEUE_EVENT]) {
                nodes { ... on RemovedFromMergeQueueEvent { createdAt reason } }
              }
            }
          }
        }`;
}

export interface SnapshotOptions extends GhOptions {
  cursor?: PyJson | undefined;
  includeChecks?: boolean;
  policyRef?: string | null | undefined;
}

/**
 * `_status_snapshot`: the PR's queue fields; with a policy ref also `_policy_blob_present`,
 * `_policy_blob_oid`, `_base_tip_oid` and, when its pagination is readable, `_linked_issues`.
 * `number` is the text a caller matched; a slug or number Python would reject defers.
 */
export function statusSnapshot(
  ctx: GhContext,
  host: string,
  slug: string,
  number: string,
  options: SnapshotOptions = {},
): PyJson {
  const { cursor, includeChecks = true, policyRef } = options;
  const timing = { timeout: options.timeout, deadline: options.deadline };
  const parts = slug.split("/");
  if (parts.length < 2) throw new PyValueError("not enough values to unpack (expected 2, got 1)");
  if (parts.length > 2)
    throw new PyValueError(`too many values to unpack (expected 2, got ${parts.length})`);
  const ref = policyRef ?? "";
  const variables: [string, PyJson][] = [
    ["owner", parts[0] ?? ""],
    ["name", parts[1] ?? ""],
    ["number", intOf(number)],
  ];
  if (pyTruthy(cursor)) variables.push(["cursor", cursor ?? null]);
  if (ref !== "")
    variables.push(
      ["baseRefQual", `refs/heads/${ref}`],
      ["orchExpr", `${ref}:.agents/orchestration.md`],
      ["agentsExpr", `${ref}:AGENTS.md`],
    );
  const query = snapshotQuery(includeChecks, ref !== "");
  const data = graphql(ctx, host, query, variables, { ...timing, exposeErrors: true });
  const repo = at(data, "repository");
  const pull = at(repo, "pullRequest");
  if (ref === "") return pull;
  const [present, digest] = policyBlobOidFromGraphql(repo);
  const meta = new Map<string, PyJson>([
    ["_policy_blob_present", present],
    ["_policy_blob_oid", digest],
    ["_base_tip_oid", baseTipOidFromGraphql(repo)],
  ]);
  const links = dictGet(pull, "closingIssuesReferences");
  const page = isDict(links) ? links.get("pageInfo") : null;
  const nodes = isDict(links) ? links.get("nodes") : null;
  if (isList(nodes) && isDict(page) && typeof page.get("hasNextPage") === "boolean")
    meta.set(
      "_linked_issues",
      page.get("hasNextPage") === true
        ? githubClosingIssues(
            ctx,
            `${host}/${slug}#${number}`,
            at(pull, "headRefOid"),
            at(pull, "baseRefName"),
            timing,
          ).map((s): PyJson => s)
        : sortedText(new Set(issueRefs(host, nodes))).map((s): PyJson => s),
    );
  // A `_linked_issues` list GitHub sent would stay, and Python tells it from the tuple it reads.
  if (!meta.has("_linked_issues") && (pull as PyObject).has("_linked_issues"))
    throw new LandingInvariant("unexpected private field in GitHub response");
  return new Map([...(pull as PyObject), ...meta]);
}

/** `_check_contexts`: the rollup's contexts connection on the PR head, or null without a rollup. */
export function checkContexts(pull: PyJson | undefined): PyObject | null {
  const commits = dictGet(pull, "commits");
  const nodes = isDict(commits) ? commits.get("nodes") : null;
  if (!isList(nodes) || nodes.length === 0)
    throw new PyValueError("GitHub returned incomplete commits connection");
  const last = nodes.at(-1);
  const commit = isDict(last) ? last.get("commit") : null;
  if (!isDict(commit)) throw new PyValueError("GitHub returned an invalid commit object");
  if (!pyEq(commit.get("oid"), at(pull, "headRefOid")))
    throw new UnknownRequiredChecks(
      "GitHub required checks are unknown: check-rollup commit differs from the PR head",
    );
  if (!commit.has("statusCheckRollup"))
    throw new PyValueError("GitHub returned incomplete statusCheckRollup field");
  const rollup = commit.get("statusCheckRollup");
  if (rollup === null) return null;
  if (!isDict(rollup))
    throw new PyValueError("GitHub returned an invalid statusCheckRollup response");
  const contexts = rollup.get("contexts");
  if (!isDict(contexts) || !isList(contexts.get("nodes")))
    throw new PyValueError("GitHub returned incomplete required check contexts");
  return contexts;
}
