// A PR's landing state read with its forge-confirmed closing references (orch_landing
// `github_landing_state`), and whether a branch admits through a merge queue (`github_queue`,
// with the command that retries that read by hand). Every query is byte for byte Python's.
import { shellQuote } from "../../../commands-dispatch/pycompat.ts";
import type { ForgeItem } from "../forge-item.ts";
import { HEX_OID } from "./blobs.ts";
import { LandingInvariant, PyTypeError, PyValueError } from "./errors.ts";
import { graphql } from "./gh.ts";
import type { GhContext, GhOptions, Variables } from "./gh.ts";
import { isDict, isList } from "./py-json.ts";
import type { PyJson, PyObject } from "./py-json.ts";
import { at, nextCursor, pyEq, pyTruthy, sameItem, sortedText } from "./py-value.ts";
import { closingLinks, intOf, TARGET, unreadable } from "./snapshot.ts";

const LANDING_QUERY = `
        query($owner:String!, $name:String!, $number:Int!, $cursor:String) {
          repository(owner:$owner, name:$name) {
            pullRequest(number:$number) {
              headRefOid baseRefName merged closed mergeQueueEntry { id }
              timelineItems(last:1, itemTypes:[ADDED_TO_MERGE_QUEUE_EVENT, REMOVED_FROM_MERGE_QUEUE_EVENT,
                                              BASE_REF_CHANGED_EVENT, HEAD_REF_FORCE_PUSHED_EVENT, PULL_REQUEST_COMMIT]) {
                nodes { __typename ... on RemovedFromMergeQueueEvent { id reason } }
              }
              closingIssuesReferences(first:100, after:$cursor) {
                nodes { number repository { nameWithOwner } }
                pageInfo { endCursor hasNextPage }
              }
            }
          }
        }`;
export const GITHUB_QUEUE_QUERY =
  "query($owner:String!, $name:String!, $branch:String!) { " +
  "repository(owner:$owner, name:$name) { mergeQueue(branch:$branch) { id } } }";

// The status of the first truthy field, else open.
const STATUS = { merged: "merged", mergeQueueEntry: "queued", closed: "closed" };
/** Head, base ref and status: merged, queued, closed or open. */
type Range = readonly [string, PyJson, string];
/** The range and its sorted closing references, or `removed` with the removal event. */
export type LandingState = readonly [string, PyJson, string, readonly string[] | PyObject];

export interface LandingStateOptions extends GhOptions {
  /** The removal event id a retry already saw; that removal reads as the open PR. */
  retryRemoved?: PyJson | undefined;
  /** Called with that id when every page showed it. */
  onRetryRemoved?: ((id: PyJson) => void) | undefined;
}

/** One page's range; a head that is not a 40 or 64 digit hex id, or a falsy base, is invalid. */
function rangeOf(pull: PyJson): Range {
  const status = Object.entries(STATUS).find(([key]) => pyTruthy(at(pull, key)))?.[1] ?? "open";
  const [head, base] = [at(pull, "headRefOid"), at(pull, "baseRefName")];
  if (typeof head !== "string") throw new PyTypeError("expected string or bytes-like object");
  if (!HEX_OID.test(head) || !pyTruthy(base))
    throw new PyValueError("GitHub supplied an invalid pull request head or target");
  return [head, base, status];
}

/** The page's last timeline event when it removed the open PR from the queue, else null. */
function removal(pull: PyJson, status: string): PyObject | null {
  const events = at(at(pull, "timelineItems"), "nodes");
  if (!isList(events)) throw new PyValueError("GitHub returned invalid timelineItems");
  const event = events.at(-1);
  const removed = isDict(event) && pyEq(event.get("__typename"), "RemovedFromMergeQueueEvent");
  return status === "open" && removed ? event : null;
}

interface Paging {
  cursor: PyJson;
  matched: PyJson;
  first: Range | null;
  issues: string[];
  cursors: PyJson[];
}

/** One page read: the state to return, or null when another page follows at `paging.cursor`. */
function landingPage(
  pull: PyJson,
  host: string,
  paging: Paging,
  options: LandingStateOptions,
): LandingState | null {
  const range = rangeOf(pull);
  const first = (paging.first ??= range);
  if (range[2] === "closed") return [...range, []];
  if (range !== first && !range.every((item, index) => sameItem(item, first[index])))
    throw new PyValueError("PR range changed while reading linked issues");
  const event = removal(pull, range[2]);
  const id = event?.get("id") ?? null;
  if (event !== null && (!pyTruthy(options.retryRemoved) || !pyEq(id, options.retryRemoved)))
    return [range[0], range[1], "removed", event];
  const tracked = event !== null && (paging.cursor === null || pyEq(paging.matched, id));
  paging.matched = tracked ? id : null;
  const page = closingLinks(host, at(pull, "closingIssuesReferences"));
  for (const ref of page.refs) paging.issues.push(ref);
  if (!page.next) {
    if (pyTruthy(paging.matched)) options.onRetryRemoved?.(paging.matched);
    return [...range, sortedText(new Set(paging.issues))];
  }
  const invalid = "GitHub returned an invalid closing reference cursor";
  paging.cursor = nextCursor(page.cursor, paging.cursors, invalid);
  return null;
}

/** `github_landing_state`: the PR's range and closing references, read on pages that agree. */
export function githubLandingState(
  ctx: GhContext,
  target: string,
  options: LandingStateOptions = {},
): LandingState {
  const [, host = "", slug = "", number = ""] = TARGET.exec(target) ?? [];
  if (host === "") throw new PyValueError("pass a GitHub target as HOST/OWNER/REPO#NUMBER");
  const [owner = "", name = ""] = slug.split("/");
  const variables: Variables = [
    ["owner", owner],
    ["name", name],
    ["number", intOf(number)],
  ];
  const timing = { timeout: options.timeout, deadline: options.deadline };
  const paging: Paging = { cursor: null, matched: null, first: null, issues: [], cursors: [] };
  try {
    for (;;) {
      const { cursor } = paging;
      const paged: Variables = cursor === null ? variables : [...variables, ["cursor", cursor]];
      const data = graphql(ctx, host, LANDING_QUERY, paged, timing);
      const state = landingPage(at(at(data, "repository"), "pullRequest"), host, paging, options);
      if (state !== null) return state;
    }
  } catch (error) {
    if (unreadable(error))
      throw new PyValueError("check GitHub access to PR status and closing references");
    throw error;
  }
}

/** `item.repo.split("/")` into host, owner and name; Python's unpacking error decides others. */
function repoParts(item: ForgeItem): [string, string, string] {
  const [host = "", owner = "", name, ...rest] = item.repo.split("/");
  if (name === undefined)
    throw new LandingInvariant(
      `not enough values to unpack (expected 3, got ${item.repo.split("/").length})`,
    );
  if (rest.length > 0)
    throw new LandingInvariant(`too many values to unpack (expected 3, got ${3 + rest.length})`);
  return [host, owner, name];
}

/** `github_queue`: whether `branch` admits through a merge queue, null when the read fails. */
export function githubQueue(
  ctx: GhContext,
  item: ForgeItem,
  branch: string,
  deadline?: number,
): boolean | null {
  const [host, owner, name] = repoParts(item);
  const variables: Variables = [
    ["owner", owner],
    ["name", name],
    ["branch", branch],
  ];
  try {
    const data = graphql(ctx, host, GITHUB_QUEUE_QUERY, variables, { deadline });
    const queue = at(at(data, "repository"), "mergeQueue");
    if (queue === null) return false;
    const id = at(queue, "id");
    if (typeof id === "string" && id !== "") return true;
  } catch (error) {
    // Python's (OSError, ValueError, SubprocessError, KeyError, TypeError).
    if (!unreadable(error) && !(error instanceof PyValueError)) throw error;
  }
  return null;
}

/** The `gh api graphql` command that retries `github_queue` by hand (orch_landing_preflight). */
export function queueRecovery(item: ForgeItem, branch: string): string {
  const [host, owner, name] = repoParts(item);
  const fields = Object.entries({ query: GITHUB_QUEUE_QUERY, owner, name, branch });
  const flags = fields.flatMap(([key, value]) => ["-f", `${key}=${value}`]);
  return ["gh", "api", "--hostname", host, "graphql", ...flags].map(shellQuote).join(" ");
}
