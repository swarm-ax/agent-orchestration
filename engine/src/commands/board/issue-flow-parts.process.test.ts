import assert from "node:assert/strict";
import test from "node:test";

import type { PyJson } from "../landing/forge/py-json.ts";
import { Deferral } from "../shared/result.ts";
import { defers, matches, micros, plain, py, python } from "./issue-flow-fixture.process.test.ts";
import { githubCommand, githubIssuePages, manualLine } from "./issue-flow-github.ts";
import { issueFlowRepositories, repository } from "./issue-flow-repo.ts";
import { priority, summarizeIssueFlow } from "./issue-flow-summary.ts";
import { flowCounts } from "./issue-flow.ts";

const REPOS = [
  "o/r",
  "O/R",
  "o/r.git",
  "o/..",
  "o/.",
  "../r",
  "a.b/c",
  "github.com/O/R",
  "GitHub.com/o/r",
  "github.com/o/r.git",
  "github.com/o/..",
  "github.com/./r",
  "example.com:443/A/b.git",
  "example.com:0443/a",
  "example.com:8443/a/b/c",
  "example.com/a#1",
  "o/r#1",
  "o r/x",
  "o",
  "",
  "o/r\n",
  "é/r",
  "o/é",
  "h/a//b",
  "github.com/o",
  "o_o/r",
  "-o/r",
  "h.io:x/a",
  null,
  3,
  ["o/r"],
];

void test("repository and the GitHub command match Python", () => {
  matches("repository", REPOS, repository);
  const names = [
    "github.com/o/r",
    "github.com/o",
    "github.com/o/r/s",
    "gitlab.com/o/r",
    "github.com/o/r's",
    "github.com/o/r s",
    "github.com/é/r",
    "github.com/ı/r'β",
    "github.com",
    "h/o/r",
  ];
  matches("command", names, (name: string) => githubCommand(name, "2026-03-01"));
  matches("manual", names, (name: string) => manualLine(name, "2026-03-01"));
});

const planned = (...lines: string[]) => ({ plain: lines, span: [0, lines.length] });

void test("repositories match Python and defer before the remote lookup", () => {
  const cases = [
    { records: [], forgeRepo: "O/R" },
    { records: [], forgeRepo: "bad", boardRepo: "o/r", defaultRepo: "a/b" },
    { records: [], forgeRepo: "", boardRepo: "o/r" },
    { records: [], defaultRepo: "a/b" },
    { records: [], defaultRepo: null },
    { records: [planned("## Current state", "Repo: `o/r`"), planned("- **Forge repo**: x/y")] },
    { records: [planned("Repository:", "  - a/b", "  - c/d")], defaultRepo: "z/z" },
    { records: [planned("Repo:\u3000", "\u2003- a/b\u00a0", "  - c/d")] },
    { records: [planned("Repo: a/b", "Forge\u00a0repo: c/d")] },
    { records: [planned("Repository: \u0060acme/widgets\u0060\u0085")] },
    { records: [planned("Repo: nope")], defaultRepo: "z/z" },
    {
      records: [
        { plain: ["Repo: a/b"], snapshotRepo: "s/s" },
        { plain: [], snapshotRepo: 4 },
      ],
    },
    { records: [{ plain: ["Repo: a/b", "Repo: c/d"], span: [0, 1] }, planned("Repo: h.io/g/p")] },
  ];
  matches("repositories", cases, (value: (typeof cases)[number]) =>
    issueFlowRepositories({ ...value, records: value.records as never }),
  );
  defers(() => issueFlowRepositories({ records: [], defaultRepo: null, repo: "." }));
  assert.deepEqual(issueFlowRepositories({ records: [], defaultRepo: "a/b", repo: "." }), [
    "github.com/a/b",
  ]);
});

const node = (extra: object) => ({
  __typename: "Issue",
  number: 1,
  state: "OPEN",
  createdAt: "2026-03-01T00:00:00Z",
  ...extra,
});
const page = (nodes: unknown, open: unknown, more: unknown = false, extra: object = {}) =>
  JSON.stringify({
    data: {
      repository: { openIssues: { totalCount: open } },
      search: { issueCount: 2, pageInfo: { hasNextPage: more }, nodes },
    },
    ...extra,
  });
const count = (value: unknown) =>
  page([], 0).replace('"issueCount":2', `"issueCount":${String(value)}`);

void test("GitHub issue pages match Python", () => {
  const closed = node({ number: 2, state: "CLOSED", closedAt: "2026-03-02T00:00:00Z" });
  const labelled = node({ body: "Priority: P1", labels: { nodes: [{ name: "p0" }] } });
  const cases = [
    "",
    "  ",
    page([node({})], 1),
    page([node({}), closed], 1),
    page([labelled], 1),
    page([node({})], 1, true) + "\n\u00a0" + page([node({ number: 1.0, state: "CLOSED" })], 0),
    page([node({})], 1, true) + page([node({ number: "1" })], 2),
    page([], 0) + page([], 0),
    page([], 0, true),
    page([], 0) + "x",
    "{",
    "[]",
    "1 2",
    "null",
    page([node({})], 1.0),
    page([node({})], true),
    page([node({})], "1"),
    page([node({})], 2),
    page([], 0, false, { errors: [] }),
    page([], 0, false, { errors: {} }),
    page([], 0, false, { errors: [1] }),
    page([], 0, false, { errors: 0.0 }),
    page([], 0, ""),
    page([], 0, "yes"),
    page({}, 0),
    page("", 0),
    page("ab", 0),
    page(null, 0),
    page([1], 0),
    page([{}], 0),
    page([{ __typename: "PullRequest" }], 0),
    page([node({ state: 1 })], 1),
    page([node({ number: [] })], 1),
    page([node({ labels: null })], 1),
    page([node({ labels: {} })], 1),
    page([node({ labels: { nodes: {} } })], 1),
    page([node({ labels: { nodes: [{}] } })], 1),
    page([node({ labels: { nodes: null } })], 1),
    page([{ __typename: "Issue", number: 1 }], 0),
    count(1000),
    count(1001),
    count(-1),
    count(0.5),
    count(true),
    count('"2"'),
    count("NaN"),
    '{"data":null}',
    '{"data":{}}',
    "\ufeff{}",
  ];
  matches("pages", cases, githubIssuePages);
});

void test("priority matches Python", () => {
  const labelled = (...labels: unknown[]) => ({ labels });
  const cases = [
    {},
    { body: "Priority: p2" },
    { body: "priority: P3\r\nx" },
    { body: "Priority: p1\nPriority: p1" },
    { body: "Priority: p9", ...labelled("P1") },
    { body: 4, labels: "p1" },
    { labels: null },
    labelled("p0"),
    labelled(" Priority: P1 "),
    labelled("priority/p2", "P2"),
    labelled("p1", "p2"),
    labelled("priority p3"),
    labelled("priority-_:/p0"),
    labelled("priorityp0"),
    labelled("prıority p1"),
    labelled("PRİORİTY p1"),
    labelled("p4", 7, null, "bug"),
    labelled("p1\n"),
    labelled("x p1"),
    labelled("\u0085p1\u001c"),
    labelled("\ufeffp1"),
    labelled("priority\u00a0p1"),
  ];
  matches("priority", cases, (value: object) => priority(py(value) as never));
});

const NOW = "2026-03-10T12:00:00+00:00";
const issue = (created: unknown, closed: unknown = null, extra: object = {}) => ({
  created_at: created,
  closed_at: closed,
  state: closed === null ? "open" : "closed",
  ...extra,
});
const day = (date: number, time = "00:00:00") =>
  `2026-03-${String(date).padStart(2, "0")}T${time}Z`;

function generated(seed: number) {
  let state = seed;
  const next = (limit: number) => (state = (state * 48_271) % 2_147_483_647) % limit;
  const stamp = () => day(1 + next(12), `${String(next(24)).padStart(2, "0")}:00:00`);
  const issues = Array.from({ length: next(12) }, () => {
    const [first, second] = [stamp(), stamp()].sort();
    const labels = [["p0"], ["p1"], [], ["p2", "p3"]][next(4)];
    return issue(first, next(2) === 0 ? null : second, { labels });
  });
  return { issues, now: NOW };
}

void test("summaries match Python", () => {
  const streak = Array.from({ length: 5 }, (_, at) => issue(day(9 - at), null, { labels: ["p1"] }));
  const cases = [
    { issues: null, now: NOW },
    { issues: [], now: NOW },
    { issues: streak, now: NOW },
    { issues: [issue(day(3, "12:00:00"), day(3, "12:00:00"))], now: NOW },
    { issues: [issue(day(3, "11:59:59.999999"), day(11))], now: NOW },
    { issues: [issue(day(11)), issue("2026-03-09T23:30:00-01:00")], now: NOW },
    { issues: [issue("2026-03-09T00:00:00")], now: NOW },
    { issues: [issue(day(2), day(1))], now: NOW },
    { issues: [{ created_at: day(2), state: "closed" }], now: NOW },
    { issues: [issue(day(2), "junk", { state: "open" })], now: NOW },
    { issues: [issue(day(2), null, { state: "OPEN" })], now: NOW },
    { issues: [issue(20_260_301)], now: NOW },
    { issues: [7], now: NOW },
    { issues: [issue("1800-01-02T00:00:00Z")], now: "1800-01-09T00:00:00+00:00" },
    ...Array.from({ length: 150 }, (_, at) => generated(at + 1)),
  ];
  matches("summary", cases, (value: (typeof cases)[number]) =>
    summarizeIssueFlow(
      value.issues === null ? undefined : (py(value.issues) as PyJson[]),
      micros(value.now),
    ),
  );
  matches(
    "summary",
    [{ issues: [issue("2026-W10-1T00:00:00Z")], now: NOW }],
    (value: { issues: object[]; now: string }) =>
      summarizeIssueFlow(py(value.issues) as PyJson[], micros(value.now)),
  );
  matches(
    "counts",
    [
      { counts: {}, total: false },
      { counts: { open: 2, closed: -1 }, total: true },
    ],
    (value: { counts: object; total: boolean }) =>
      flowCounts(py(value.counts) as never, ", ", value.total),
  );
});

// `[a-z]` under Python's IGNORECASE also takes U+212A (Kelvin), U+017F, U+0131 and U+0130.
void test("repository names with Python's case variants resolve as Python does", () => {
  const names = [
    "o/K",
    "O/k",
    "o/\u212a",
    "\u212a/r",
    "o/\u017f",
    "o/\u0131",
    "o/\u0130",
    "o/é",
    "ß/r",
  ];
  matches("repository", names, repository);
  const cases = [
    { records: [], forgeRepo: "o/K" },
    { records: [], defaultRepo: "o/\u212a" },
    { records: [planned("Repo: o/K"), planned("Repo: o/\u212a"), planned("Repo: o/\u017f")] },
  ];
  matches("repositories", cases, (value: (typeof cases)[number]) =>
    issueFlowRepositories({ ...value, records: value.records as never }),
  );
});

void test("a timestamp the port cannot read as Python does defers", () => {
  const forms = [
    "2026-03-09T00:00:00+00:00:00.999999",
    "2026-03-09T00:00:00-00:00:00.5",
    "2026-03-09T00:00:00+00:00:00,5",
    "2026-03-09T00:00:00+01:00:00,25",
    "2026-03-09T00:00:00+00:00:00.1234567",
    "2026-03-09T24:00:00+00:00",
    "2026-03-09T00:00:00,1234567+00:00",
    "2026-03-09T00:00:00.1234567Z",
  ];
  const cases = forms.map((created) => ({ issues: [issue(created)], now: NOW }));
  const expected = python(cases.map((value) => ["summary", value]));
  forms.forEach((created, at) => {
    assert.notEqual(expected[at], null, `Python reads ${created}`);
    try {
      const port = summarizeIssueFlow(py([issue(created)]) as PyJson[], micros(NOW));
      assert.deepEqual(plain(port), expected[at], created);
    } catch (error) {
      if (!(error instanceof Deferral)) throw error;
    }
  });
});
