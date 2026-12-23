// Rows for `refNamesTarget` (`_check_ref_against_target` without a ledger row, after
// `normalize_canonical_target`), each as Python 3.14 answers it.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Defer } from "../review/report-text.ts";
import { refNamesTarget } from "./ref-target.ts";

const GITHUB = "github.com/Acme/Repo#12";
const GITHUB_ROWS: readonly (readonly [unknown, boolean])[] = [
  [undefined, true],
  [null, true],
  ["", false],
  ["  ", false],
  ["PR-12", true],
  [" PR-12 ", true],
  ["\tPR-12\n", true],
  ["pr-12", false],
  ["PR-012", false],
  ["12", false],
  ["#12", false],
  [12, false],
  ["github.com/acme/repo#12", true],
  ["GITHUB.COM/Acme/Repo#12", true],
  ["github.com/acme/repo#13", false],
  ["https://github.com/Acme/Repo/pull/12", true],
  ["HTTPS://GitHub.com:443/acme/repo/pulls/12/files?x=1#y", true],
  ["http://github.com:80/acme/repo/pull/12", true],
  ["https://github.com:80/acme/repo/pull/12", false],
  ["https://github.com/acme/repo/issues/12", false],
  ["https://github.com/acme/repo/-/merge_requests/12", true],
  ["https://github.com/acme/repo/pull/12/commits/abc", true],
  ["https://github.com/acme/repo/pull/12/blame", false],
  ["https://u@github.com/acme/repo/pull/12", false],
  ["https://github.com/acme/repo.git/pull/12", false],
  ["https://github.com/acme/repo/pull/12\n", true],
  ["https://github.com/acme/repo/pull/12 x", false],
  ["https://github.com/acme/repo/pull/12#a\u0001b", false],
  ["https://github.com/acme/repo/pull/12?q=\u0007", false],
  ["https://github.com/acme/repo/ISSUES/12", false],
  ["https://github.com/acme/repo/PULL/12", true],
];

void test("a --ref names a GitHub target as PR-N, the item or its change request URL", () => {
  for (const [ref, expected] of GITHUB_ROWS)
    assert.equal(refNamesTarget(GITHUB, ref), expected, JSON.stringify(ref));
});

void test("outside GitHub the path keeps its case, and a target that is not canonical names nothing", () => {
  const lab = "gitlab.example.org:8443/G/sub/P#7";
  for (const [ref, expected] of [
    ["https://gitlab.example.org:8443/G/sub/P/-/merge_requests/7", true],
    ["https://gitlab.example.org:8443/g/sub/p/-/merge_requests/7", false],
    ["gitlab.example.org:8443/G/sub/P#7", true],
    ["https://gitlab.example.org:8443/G/sub/P/pull-requests/7/overview", true],
    ["PR-7", true],
  ] as const)
    assert.equal(refNamesTarget(lab, ref), expected, ref);
  assert.equal(refNamesTarget("not a target", "PR-1"), false);
  assert.equal(refNamesTarget("github.com/o/r#0", undefined), false);
});

void test("a --ref with non-ASCII text defers: Python's Unicode strip and lower decide it", () => {
  for (const ref of ["\u3000PR-12", "https://github.com/acme/r\u212aepo/pull/12"])
    assert.throws(() => refNamesTarget(GITHUB, ref), Defer, ref);
});
