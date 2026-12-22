// The rows the GitHub landing unit tests share: PR 7 at HEAD on main as GitHub's REST and GraphQL
// answers show it, the requests, and `land`, which runs `githubLanding` on scripted gh runs.
import assert from "node:assert/strict";

import type { Exec, ExecOutcome } from "../../../core/git-exec.ts";
import { githubLanding, pyJsonLoads } from "./entry.ts";
import type { GhContext, PyJson, PyObject } from "./entry.ts";

export const HEAD = "0123456789abcdef0123456789abcdef01234567";
export const BASE = "b".repeat(40);
export const OTHER = "e".repeat(40);
export const SHA = "a".repeat(64);
export const TARGET = "github.com/o/r#7";
export const CHANGED = "forge range changed before execution";
export const ENTRY = { id: "MQE_1", enqueuedAt: "2026-01-02T00:00:00Z" };

export const py = (value: unknown): PyJson => pyJsonLoads(JSON.stringify(value));
export const dict = (value: unknown): PyObject => py(value) as PyObject;
export const text = (value: string): Uint8Array => new TextEncoder().encode(value);
export const ok = (body: unknown): ExecOutcome => ({
  kind: "exit",
  status: 0,
  stdout: text(typeof body === "string" ? body : JSON.stringify(body)),
  stderr: text(""),
});
export const failed = (stderr: string): ExecOutcome => ({
  kind: "exit",
  status: 1,
  stdout: text(""),
  stderr: text(stderr),
});

/** A JSON object as GitHub sends it. */
export type Json = Record<string, unknown>;

/** The REST pull, the base ref and the policy snapshot of PR 7 at HEAD on main. */
export const pull = (fields: Json = {}, base: Json = {}): Json => ({
  node_id: "PR_7",
  number: 7,
  state: "open",
  draft: false,
  merged: false,
  head: { sha: HEAD },
  base: { ref: "main", sha: BASE, repo: { full_name: "o/r" }, ...base },
  ...fields,
});
export const ref = (fields: Json = {}, branch = "main"): Json => ({
  ref: `refs/heads/${branch}`,
  object: { type: "commit", sha: BASE },
  ...fields,
});
export const check = (conclusion: string | null, isRequired: unknown = true): Json => ({
  name: "CI",
  conclusion,
  isRequired,
});
export function snapshot(fields: Json = {}, repo: Json = {}, checks: unknown[] = []): Json {
  const page = { hasNextPage: false, endCursor: null };
  const rollup = { contexts: { nodes: checks, pageInfo: page } };
  const pullRequest = {
    headRefOid: HEAD,
    baseRefName: "main",
    merged: false,
    mergeCommit: { oid: OTHER },
    mergeQueueEntry: null,
    mergeStateStatus: "BLOCKED",
    timelineItems: { nodes: [] },
    commits: { nodes: [{ commit: { oid: HEAD, statusCheckRollup: rollup } }] },
    closingIssuesReferences: {
      nodes: [{ number: 1, repository: { nameWithOwner: "o/r" } }],
      pageInfo: page,
    },
    ...fields,
  };
  const blob = { __typename: "Blob", oid: SHA };
  const tip = { target: { oid: BASE } };
  const repository = { orchestrationBlob: blob, agentsBlob: null, baseRef: tip, pullRequest };
  return { data: { repository: { ...repository, ...repo } } };
}
export const queued = (entry: unknown = ENTRY): Json => ({
  data: { enqueuePullRequest: { mergeQueueEntry: entry } },
});
export const request = (fields: Json = {}): PyObject =>
  dict({
    operation: "queue",
    target: TARGET,
    repo: "github.com/o/r",
    expected_base_ref: "main",
    expected_head: HEAD,
    expected_base: BASE,
    ...fields,
  });
export const HAPPY = [ok(pull()), ok(ref()), ok(snapshot()), ok(queued())];

/** What a run returned or raised, each gh run's arguments, the runs left and the clock reads. */
export interface Landed {
  result: PyJson | Error;
  args: string[][];
  left: number;
  reads: number;
}

/** Runs `githubLanding` on scripted gh runs; the clock reads `ticks` in turn, then the last. */
export function land(
  outcomes: ExecOutcome[],
  req: PyObject,
  options: Parameters<typeof githubLanding>[2] = {},
  ticks = [0],
): Landed {
  const runs = [...outcomes];
  const args: string[][] = [];
  const exec: Exec = (call) => {
    args.push([...call.args]);
    const outcome = runs.shift();
    assert.ok(outcome, "unexpected gh run");
    return outcome;
  };
  let reads = 0;
  const clock = {
    monotonic: () => {
      reads++;
      return (ticks.length > 1 ? ticks.shift() : ticks[0]) ?? 0;
    },
  };
  const ctx: GhContext = {
    exec,
    clock,
    probe: () => "runs",
    plain: () => true,
    cwd: "/repo",
    env: { PATH: "/bin" },
  };
  let result: PyJson | Error;
  try {
    result = githubLanding(ctx, req, options);
  } catch (error) {
    if (error instanceof assert.AssertionError || !(error instanceof Error)) throw error;
    result = error;
  }
  return { result, args, left: runs.length, reads };
}
/** The text a row expects: all of it, or how it starts or ends. */
export type Text = string | { start: string } | { end: string };
export const raises = (
  result: unknown,
  kind: new (...args: never[]) => Error,
  message?: Text,
): void => {
  assert.ok(result instanceof kind, String(result));
  if (typeof message === "string") assert.equal(result.message, message);
  else if (message && "start" in message)
    assert.ok(result.message.startsWith(message.start), result.message);
  else if (message) assert.ok(result.message.endsWith(message.end), result.message);
};
