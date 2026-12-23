// The queue rejection classifier (cases.md F1.1-F1.15): which failed queue calls are definite
// rejections, and which of those mean pending required checks.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Defer } from "../../review/report-text.ts";
import {
  adapterQueueRejected,
  CalledProcessError,
  get,
  graphqlPendingError,
  hasNon422HttpCode,
  hasPartialGraphqlData,
  isDict,
  isPartialData,
  isPendingChecksRejection,
  isPendingText,
  JsonDecodeError,
  parseJsonNoPartial,
  pyJsonLoads,
  PyOSError,
  PyTypeError,
  PyValueError,
  QueueOutcomeUnknown,
  TimeoutExpired,
} from "./entry.ts";

const called = (stdout: string | null, stderr: string | null) =>
  new CalledProcessError(1, stdout, stderr);
const errors = (message: unknown) => JSON.stringify({ errors: [{ message }] });
const PENDING = 'Required status check "CI" is expected.';

void test("GraphQL data counts as partial when a field is set, and streams parse to clean objects", () => {
  assert.equal(isPartialData(undefined), false);
  assert.equal(isPartialData(null), false);
  assert.equal(isPartialData(pyJsonLoads('{"a": null}')), false);
  assert.equal(isPartialData(pyJsonLoads('{"a": null, "b": 0}')), true);
  assert.equal(isPartialData(pyJsonLoads("[]")), true);
  assert.equal(isPartialData(""), true);
  for (const stream of [null, 5, "", " \t", "\t\n", "\n", "\r\n"])
    assert.equal(parseJsonNoPartial(stream), null);
  for (const stream of [
    "\n\n",
    "\ufeff{}",
    " \ufeff{}",
    "[]",
    "{",
    '{"a": 1, "a": 2}',
    '{"data": {"x": 1}}',
  ])
    assert.equal(parseJsonNoPartial(stream), false, JSON.stringify(stream));
  const clean = parseJsonNoPartial('{"data": {"x": null}, "errors": []}\n');
  assert.ok(isDict(clean) && get(clean, "errors") !== undefined);
  assert.equal(hasPartialGraphqlData("", 5, "junk", '{"data": null}'), false);
  assert.equal(hasPartialGraphqlData('\ufeff\ufeff {"data": {"x": 1}}'), true);
  assert.equal(hasPartialGraphqlData(' \ufeff{"data": {"x": 1}}'), true);
  assert.equal(hasPartialGraphqlData('{"a": 1, "a": 1}'), true);
  assert.equal(hasPartialGraphqlData('{"a": 1, "a": 1'), false);
  assert.equal(hasNon422HttpCode("HTTP 422", "http/2 422"), false);
  assert.equal(hasNon422HttpCode("gh: Not Found (HTTP 404)"), true);
  assert.equal(hasNon422HttpCode("HTTP 4220", "XHTTP 404", 5), false);
  assert.throws(() => hasNon422HttpCode("HTTP 404 caf\u00e9"), Defer);
});

void test("adapter_queue_rejected: only a definite refusal counts (F1.1-F1.8)", () => {
  const rows: [unknown, boolean, string][] = [
    [new PyOSError("No such file or directory"), true, "F1.1 the adapter never started"],
    [new TimeoutExpired(15), false, "F1.2 not a CalledProcessError"],
    [new PyValueError("x"), false, "F1.2"],
    [
      called('{"data": {"enqueuePullRequest": {"id": 1}}, "errors": [{"message": "x"}]}', ""),
      false,
      "F1.3 partial data",
    ],
    [called("", '{"a": 1, "a": 2}'), false, "F1.3 a repeated key"],
    [called("not json", ""), false, "F1.4 stdout is not a clean object"],
    [called("[]", ""), false, "F1.4"],
    [called("", "gh: Not Found (HTTP 404)"), true, "F1.5 one 4xx code"],
    [called("", "HTTP 408 timeout"), false, "F1.5 408 may have committed"],
    [called("", "HTTP 500"), false, "F1.5 a 5xx code"],
    [called("", "HTTP 404\nHTTP 422"), false, "F1.5 two codes"],
    [called(errors("x"), "HTTP 600"), true, "F1.5 600 is no HTTP status"],
    [
      called(errors("Pull request is not mergeable"), ""),
      true,
      "F1.6 an errors list with a message",
    ],
    [called("", errors("x")), true, "F1.6 in stderr"],
    [called(errors("  "), ""), false, "F1.6 a blank message"],
    [called(errors(5), ""), false, "F1.6 a message that is not text"],
    [
      called("", "gh: GraphQL: Pull request is in clean status (enqueuePullRequest)\n"),
      true,
      "F1.7",
    ],
    [called("", `gh: Pull request ${PENDING}`), true, "F1.7 the required-check line"],
    [called("", `GH: PULL REQUEST ${PENDING.toUpperCase()}`), true, "F1.7 any case"],
    [called("", "GraphQL: x (enqueuepullrequest)"), false, "F1.7 that line keeps its case"],
    [called("", "gh: GraphQL: x (enqueuePullRequest)\nmore"), false, "F1.7 one line only"],
    [called("{}", "gh: GraphQL: x (enqueuePullRequest)"), false, "F1.7 stdout must be empty"],
    [called("", "something went wrong"), false, "F1.8 otherwise"],
  ];
  for (const [exc, rejected, row] of rows) assert.equal(adapterQueueRejected(exc), rejected, row);
});

void test("_is_pending_text: one line that unambiguously says required checks are pending", () => {
  const rows: [string, boolean][] = [
    [PENDING, true],
    ["required check ok is pending", false],
    ["required status build-and-deploy \u2014 in progress", false],
    [`gh: Pull request ${PENDING}`, true],
    ['Required status check "is" is expected', false],
    ["required status checks are pending", true],
    ["HTTP 422: Required checks are still in progress.", true],
    ["gh: GraphQL: required checks: pending (enqueuePullRequest)", true],
    ["required status checks \u2014 in progress", true],
    ["required checks are pending \u2014 waiting for status", true],
    ["required checks have not yet completed", true],
    ["waiting for required status checks to pass", true],
    ["status checks are still queued (HTTP 422)", true],
    ["required checks are pending (HTTP 422) .", true],
    ["gh: HTTP 422: GraphQL: required checks are pending", true],
    ["HTTP 423: required checks are pending", false],
    ["required check lint remains pending", true],
    ["required check lint queued", true],
    ["required check ci/build is pending", true],
    ["required check xfailed is pending", true],
    // A word the non-pending pattern holds wins, even as a check name.
    ["required check failed is pending", false],
    ["required check optional is pending", false],
    ["required check draft is queued", false],
    ["required checks are failing", false],
    ["required checks are pending\nsecond line", false],
    ["Pull request is not mergeable", false],
    ["CI is pending", false],
    ["", false],
    [" \t\n", false],
  ];
  for (const [raw, pending] of rows) assert.equal(isPendingText(raw), pending, raw);
  // A known check name, unless the text negates it; apostrophes fold before the negation test.
  assert.equal(isPendingText("CI is pending", ["CI"]), true);
  assert.equal(isPendingText("checks CI is still pending.", [" CI "]), true);
  assert.equal(isPendingText("release: queued", ["release"]), true);
  assert.equal(isPendingText("a.b(c)+ is queued", ["a.b(c)+"]), true);
  assert.equal(isPendingText("axb(c)+ is queued", ["a.b(c)+"]), false);
  assert.equal(isPendingText("CI  /  no-op is pending", ["CI / no-op"]), true);
  assert.equal(isPendingText("ci-not is pending", ["ci-not"]), true);
  assert.equal(isPendingText("timed out is pending", ["timed out"]), false);
  assert.equal(isPendingText("rate limit: queued", ["rate limit"]), false);
  assert.equal(isPendingText("No CI is pending", ["No CI"]), false);
  assert.equal(isPendingText("CI isn\u2019t pending", ["CI isn't"]), false);
  assert.equal(isPendingText("CI is pending", [1, "", "build\tx"]), false);
  assert.equal(isPendingText(5), false);
  assert.throws(() => isPendingText("required checks are pending caf\u00e9"), Defer);
});

void test("is_pending_checks_rejection: a definite 422 or GraphQL refusal for pending checks", () => {
  const rows: [unknown, boolean, string][] = [
    [new QueueOutcomeUnknown(PENDING), false, "F1.10 the outcome may have committed"],
    [called("", `gh: Pull request ${PENDING}`), true, "F1.13 stderr says pending"],
    [called(errors("required checks are pending"), ""), true, "F1.12 one GraphQL error"],
    [called(errors("required checks are pending"), "\n"), true, "F1.12 an empty stderr line"],
    [
      called(errors("required checks are pending"), "gh: HTTP 422"),
      false,
      "F1.13 stderr not pending",
    ],
    [called(errors("required checks are pending"), "required checks are pending"), true, "F1.13"],
    [
      called(errors("merge conflict"), "required checks are pending"),
      false,
      "F1.13 stdout says otherwise",
    ],
    [called("", "required checks are pending (HTTP 404)"), false, "F1.11 a non-422 code"],
    [
      called('{"errors": [{"message": "required checks are pending"}], "url": "HTTP 404"}', ""),
      false,
      "F1.11 a non-422 code in stdout",
    ],
    [called('{"data": {"x": 1}}', "required checks are pending"), false, "F1.11 partial data"],
    [called("", "required checks are pending"), false, "F1.11 not a definite rejection"],
    [new PyValueError("HTTP 422: required checks are pending"), true, "F1.14 another ValueError"],
    [new JsonDecodeError("required checks are pending"), true, "F1.14 any ValueError"],
    [new PyValueError("required checks are pending (HTTP 500)"), false, "F1.14 a non-422 code"],
    [new PyValueError('{"data": {"x": 1}}'), false, "F1.14 partial data"],
    [new PyTypeError("required checks are pending"), false, "F1.15 otherwise"],
  ];
  for (const [exc, pending, row] of rows) assert.equal(isPendingChecksRejection(exc), pending, row);
  assert.equal(isPendingChecksRejection(called("", "CI is pending\n"), ["CI"]), false);
  assert.equal(isPendingChecksRejection(called(errors("CI is pending"), ""), ["CI"]), true);
  // A code inside a known name: the text alone would be pending.
  const coded = "deploy HTTP 500 is pending";
  assert.equal(isPendingText(coded, ["deploy HTTP 500"]), true);
  assert.equal(isPendingChecksRejection(new PyValueError(coded), ["deploy HTTP 500"]), false);
  assert.equal(graphqlPendingError(errors(coded), ["deploy HTTP 500"]), false);
  // A known name that repeats a key: the reader raises at the object's close, before the trailing
  // text, so the error text holds partial data.
  const repeated = '{"a":1,"a":2}';
  assert.equal(isPendingText(`${repeated} pending`, [repeated]), true);
  assert.equal(
    isPendingChecksRejection(new PyValueError(`${repeated} pending`), [repeated]),
    false,
  );
  // A name too long for a JS regex defers; Python answers True for both.
  const long = "a".repeat(40000);
  assert.throws(() => isPendingText(`${long} pending`, [long]), Defer);
  assert.throws(() => isPendingChecksRejection(new PyValueError(`${long} pending`), [long]), Defer);
  assert.equal(graphqlPendingError("", []), null);
  assert.equal(graphqlPendingError("[]", []), false);
  assert.equal(graphqlPendingError(errors("HTTP 404 required checks are pending"), []), false);
  assert.equal(
    graphqlPendingError(JSON.stringify({ errors: [{ message: "a" }, { message: "b" }] }), []),
    false,
  );
});

void test("GraphQL streams with ints past 2**53 parse as Python's do (B6m)", () => {
  const clean = parseJsonNoPartial('{"data": null, "errors": [{"id": 12345678901234567890}]}');
  assert.ok(isDict(clean) && get(clean, "errors") !== undefined);
  assert.equal(parseJsonNoPartial('{"data": {"n": 12345678901234567890}}'), false);
  assert.equal(hasPartialGraphqlData('{"data": {"n": 12345678901234567890}}'), true);
  assert.equal(hasPartialGraphqlData('{"data": null, "n": 12345678901234567890}'), false);
});
