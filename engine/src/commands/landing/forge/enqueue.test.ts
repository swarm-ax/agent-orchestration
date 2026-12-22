// The GitHub enqueue (cases.md F7, Q11): the required checks, linked issues, base tip and policy
// blob read at the exact head, the regimes and the caller's holds, the deadline, and each outcome
// of the enqueuePullRequest mutation. Each row names the class and text Python raises.
import assert from "node:assert/strict";
import { test } from "node:test";

import type { ExecOutcome } from "../../../core/git-exec.ts";
import { Defer } from "../../review/report-text.ts";
import {
  FailedRequiredChecks,
  LandingRetry,
  PendingRequiredChecks,
  PyKeyError,
  PyValueError,
  QueueOutcomeUnknown,
  UnknownRequiredChecks,
} from "./entry.ts";
import {
  BASE,
  CHANGED,
  check,
  ENTRY,
  failed,
  HAPPY,
  HEAD,
  land,
  ok,
  OTHER,
  pull,
  queued,
  raises,
  ref,
  request,
  SHA,
  snapshot,
  text,
} from "./landing-rows.test.ts";
import type { Json } from "./landing-rows.test.ts";

void test("the enqueue pre-checks at the exact head (F7.1-F7.8, Q11)", () => {
  const unknown = land(
    [ok(pull()), ok(ref()), ok(snapshot({}, {}, [check("SUCCESS", null)]))],
    request(),
  );
  const command = "gh pr checks 7 --repo github.com/o/r --web";
  raises(unknown.result, UnknownRequiredChecks, {
    end: `; verify required checks on ${HEAD} with ${command}, then use the repository's Land process`,
  });
  assert.equal((unknown.result as UnknownRequiredChecks).command, command);
  const read = land([ok(pull()), ok(ref()), failed("gh: Bad Gateway (HTTP 502)\n")], request());
  raises(
    read.result,
    LandingRetry,
    "GitHub enqueue pre-check failed (read required checks): gh: Bad Gateway (HTTP 502)",
  );
  const moved = land([ok(pull()), ok(ref()), ok(snapshot({ headRefOid: OTHER }))], request());
  raises(moved.result, LandingRetry, CHANGED);
  const linked = "forge linked issues changed before execution";
  for (const issues of [["github.com/o/r#2"], [], "x", ["github.com/o/r#1", "github.com/o/r#1"]])
    raises(land(HAPPY, request({ expected_linked_issues: issues })).result, LandingRetry, linked);
  // `tuple()` of a dict reads its keys, as Python compares them.
  for (const issues of [["github.com/o/r#1"], { "github.com/o/r#1": 0 }])
    assert.equal(land(HAPPY, request({ expected_linked_issues: issues })).result, ENTRY.enqueuedAt);
  // A queue entry that is not a dict: the status read raises AttributeError.
  const entry = ok(snapshot({ mergeQueueEntry: "queued" }));
  const garbled = land([ok(pull()), ok(ref()), entry], request());
  const unread = "GitHub enqueue pre-check failed (read required checks): invalid gh response";
  raises(garbled.result, LandingRetry, unread);
  // A pull request without its head raises KeyError, and a merge without its commit TypeError.
  for (const fields of [{ headRefOid: undefined }, { merged: true, mergeCommit: null }]) {
    const run = land([ok(pull()), ok(ref()), ok(snapshot(fields))], request());
    raises(run.result, LandingRetry, unread);
  }
  const status = land([entry, entry], request({ operation: "status", admitted: false }));
  raises(status.result, PyValueError, "GitHub queue status failed: invalid gh response");
  // Python's hold keeps a head that is not a str as given; only Python can show it.
  const at5 = (fields: Json) => snapshot({ headRefOid: 5, ...fields }, {}, [check("PENDING")]);
  const commit5 = JSON.stringify(at5({})).replace(`"oid":"${HEAD}"`, '"oid":5');
  const five = [ok(pull({ head: { sha: 5 } })), ok(ref()), ok(commit5)];
  raises(land(five, request({ expected_head: 5 })).result, Defer);
  const tip = "target base tip could not be verified before execution";
  raises(
    land([ok(pull()), ok(ref()), ok(snapshot({}, { baseRef: null }))], request()).result,
    LandingRetry,
    tip,
  );
  const blob = "target policy blob could not be verified before execution";
  const blobs = [undefined, { __typename: "Tree", oid: SHA }, { __typename: "Blob", oid: "x" }];
  for (const fields of blobs.map((orchestrationBlob) => ({ orchestrationBlob })))
    raises(
      land([ok(pull()), ok(ref()), ok(snapshot({}, fields))], request()).result,
      LandingRetry,
      blob,
    );
  // An empty base branch reads neither the base tip nor the policy blob: the tip check holds it.
  const empty = [ok(pull({}, { ref: "" })), ok(ref({}, "")), ok(snapshot({ baseRefName: "" }))];
  const noRef = request({ expected_base_ref: "" });
  const check0 = () => undefined;
  for (const options of [{}, { verifyBase: check0 }]) {
    const run = land(empty, noRef, options);
    raises(run.result, LandingRetry, tip);
    assert.ok(!(run.args[2] ?? []).some((arg) => arg.startsWith("baseRefQual=")));
  }
  // A base tip GitHub's answer carries without the policy ref needs no blob (#861 R1); `verify_base`
  // still asks for one.
  const carried = snapshot({ baseRefName: "", _base_tip_oid: BASE });
  const tipOnly = [...empty.slice(0, 2), ok(carried), ok(queued())];
  assert.equal(land(tipOnly, noRef).result, ENTRY.enqueuedAt);
  raises(land(tipOnly, noRef, { verifyBase: check0 }).result, LandingRetry, blob);
  const base = land(
    [ok(pull()), ok(ref()), ok(snapshot({}, { baseRef: { target: { oid: OTHER } } }))],
    request(),
  );
  raises(base.result, LandingRetry, CHANGED);
  const held = () => {
    throw new LandingRetry("verify held");
  };
  raises(land(HAPPY, request(), { verifyBase: held }).result, LandingRetry, "verify held");
  const key = () => {
    throw new PyKeyError("'verify'");
  };
  const keyed = land(HAPPY, request(), { verifyBase: key });
  raises(
    keyed.result,
    LandingRetry,
    "GitHub enqueue pre-check failed (read the PR node ID): invalid gh response",
  );
});

void test("the queue entry, the merged PR and the required check regimes (F7.9-F7.14)", () => {
  const entry = land([ok(pull()), ok(ref()), ok(snapshot({ mergeQueueEntry: ENTRY }))], request());
  assert.equal(entry.result, ENTRY.enqueuedAt);
  assert.equal(entry.args.length, 3);
  const merged = land([ok(pull()), ok(ref()), ok(snapshot({ merged: true }))], request());
  raises(merged.result, LandingRetry, "GitHub already reports the PR merged");
  const failing = ok(snapshot({}, {}, [check("FAILURE")]));
  const before = land(
    [ok(pull()), ok(ref()), failing],
    request({ merge_queue_checks: "before-enqueue" }),
  );
  raises(before.result, FailedRequiredChecks, `required checks failed on ${HEAD} (failed: CI)`);
  for (const regime of ["auto", "", null, "in-queue"])
    assert.equal(
      land([ok(pull()), ok(ref()), failing, ok(queued())], request({ merge_queue_checks: regime }))
        .result,
      ENTRY.enqueuedAt,
    );
  const waiting = ok(snapshot({}, {}, [check("PENDING")]));
  const wait = `wait for required checks on ${HEAD}, then rerun this command (pending: CI)`;
  for (const regime of ["auto", "before-enqueue", 0])
    raises(
      land([ok(pull()), ok(ref()), waiting], request({ merge_queue_checks: regime })).result,
      PendingRequiredChecks,
      wait,
    );
  assert.equal(
    land(
      [ok(pull()), ok(ref()), waiting, ok(queued())],
      request({ merge_queue_checks: "in-queue" }),
    ).result,
    ENTRY.enqueuedAt,
  );
  const calls: string[] = [];
  const beforeMutate = () => void calls.push("before");
  assert.equal(land(HAPPY, request(), { beforeMutate }).result, ENTRY.enqueuedAt);
  assert.deepEqual(calls, ["before"]);
  const hold = () => {
    throw new LandingRetry("before held");
  };
  const held = land(HAPPY, request(), { beforeMutate: hold });
  raises(held.result, LandingRetry, "before held");
  assert.equal(held.left, 1);
  const late = land(HAPPY, request(), { deadline: 100 }, [0, 0, 0, 100]);
  raises(
    late.result,
    PendingRequiredChecks,
    `wait for required checks on ${HEAD}, then rerun this command (pending: required checks)`,
  );
  assert.deepEqual([late.left, late.reads], [1, 4]);
});

void test("each enqueue mutation outcome (F7.15-F7.22)", () => {
  const mutate = (outcome: ExecOutcome, fields: Json = {}, pull7 = pull()) =>
    land([ok(pull7), ok(ref()), ok(snapshot()), outcome], request(fields)).result;
  const done = land(HAPPY, request());
  assert.equal(done.result, ENTRY.enqueuedAt);
  const mutation =
    "query=mutation($id:ID!, $head:GitObjectID!) { enqueuePullRequest(input:{pullRequestId:$id, " +
    "expectedHeadOid:$head}) { mergeQueueEntry { id enqueuedAt } } }";
  const [api, host, name, graphql, query, given, ...vars] = done.args.at(-1) ?? [];
  assert.deepEqual(
    [api, host, name, graphql, query, given],
    ["api", "--hostname", "github.com", "graphql", "-f", mutation],
  );
  assert.deepEqual(vars, ["-f", "id=PR_7", "-f", `head=${HEAD}`]);
  const numeric = land(
    [ok(pull({ node_id: 7 })), ok(ref()), ok(snapshot()), ok(queued({ id: "MQE_2" }))],
    request(),
  );
  assert.equal(numeric.result, null);
  assert.deepEqual(numeric.args[3]?.slice(6, 8), ["-F", "id=7"]);
  const failure = "GitHub enqueuePullRequest failed";
  const stderr = "GraphQL: Required status checks are pending (enqueuePullRequest)\n";
  const partial = { errors: [{ message: "x" }], data: queued().data };
  raises(mutate(ok(partial)), QueueOutcomeUnknown, `${failure}: x`);
  const wait = `wait for required checks on ${HEAD}, then rerun this command (pending: required checks)`;
  raises(
    mutate(ok({ errors: [{ message: "Required status checks are pending" }], data: null })),
    PendingRequiredChecks,
    wait,
  );
  raises(
    mutate(ok({ errors: [{ message: "a" }, { message: "b" }], data: null })),
    LandingRetry,
    `${failure}: a; b`,
  );
  // Two messages are never the single pending rejection, even when the first one is.
  const two = [{ message: "Required status checks are pending" }, { message: "b" }];
  raises(
    mutate(ok({ errors: two, data: null })),
    LandingRetry,
    `${failure}: Required status checks are pending; b`,
  );
  // A pending rejection names the live pending checks when the regime let them through.
  const live = ok(snapshot({}, {}, [check("PENDING")]));
  const inQueue = land(
    [ok(pull()), ok(ref()), live, failed(stderr)],
    request({ merge_queue_checks: "in-queue" }),
  );
  raises(
    inQueue.result,
    PendingRequiredChecks,
    `wait for required checks on ${HEAD}, then rerun this command (pending: CI)`,
  );
  raises(mutate(failed(stderr)), PendingRequiredChecks, wait);
  raises(
    mutate(failed("gh: Bad Gateway (HTTP 502)\n")),
    LandingRetry,
    `${failure}: gh: Bad Gateway (HTTP 502)`,
  );
  raises(
    mutate(failed("gh: Bad Gateway (HTTP 502)\n"), { one_call: true }),
    QueueOutcomeUnknown,
    `${failure}: gh: Bad Gateway (HTTP 502)`,
  );
  raises(
    mutate(failed("gh: Bad Gateway (HTTP 502)\n"), { one_call: 1 }),
    QueueOutcomeUnknown,
    `${failure}: gh: Bad Gateway (HTTP 502)`,
  );
  raises(
    mutate(failed("gh: Unprocessable (HTTP 422)\n"), { one_call: 1 }),
    LandingRetry,
    `${failure}: gh: Unprocessable (HTTP 422)`,
  );
  // A plain ValueError (a NUL in an argument) is unknown only for a one-call land.
  const nul = pull({ node_id: "PR\u00007" });
  raises(mutate(ok(queued()), {}, nul), LandingRetry, `${failure}: embedded null byte`);
  raises(
    mutate(ok(queued()), { one_call: true }, nul),
    QueueOutcomeUnknown,
    `${failure}: embedded null byte`,
  );
  const undecoded = {
    kind: "exit",
    status: 0,
    stdout: new Uint8Array([0xff]),
    stderr: text(""),
  } as const;
  raises(mutate(undecoded), QueueOutcomeUnknown, `${failure}: invalid gh response`);
  const timed = land([ok(pull()), ok(ref()), ok(snapshot()), { kind: "timeout" }], request(), {
    timeout: 15,
  });
  raises(timed.result, QueueOutcomeUnknown, `${failure}: gh timed out after 15 seconds`);
  // The deadline runs out between the hold and the mutation's run: `_gh` times out after 0 seconds.
  const zero = land(HAPPY, request(), { deadline: 100 }, [0, 0, 0, 50, 100]);
  raises(zero.result, PendingRequiredChecks, wait);
  raises(mutate({ kind: "error", message: "spawnSync gh EACCES" }), LandingRetry, {
    start: `${failure}: cannot run gh: `,
  });
  const keyErrors = [{ data: {} }, { data: { enqueuePullRequest: {} } }];
  for (const body of [
    "{",
    "[]",
    { data: null },
    { data: { enqueuePullRequest: null } },
    ...keyErrors,
  ])
    raises(mutate(ok(body)), QueueOutcomeUnknown, `${failure}: invalid gh response`);
  raises(mutate(ok('{"a":1,"a":2}')), QueueOutcomeUnknown, { start: `${failure}: duplicate` });
  const none = `${failure.replace("failed", "returned")} no queue entry`;
  for (const entry of [null, { id: 5 }, { id: " \u3000" }, { id: "" }, [ENTRY], "MQE_1"])
    raises(mutate(ok(queued(entry))), QueueOutcomeUnknown, none);
  assert.equal(mutate(ok(queued({ id: "MQE_3", enqueuedAt: 5 }))), 5);
});
