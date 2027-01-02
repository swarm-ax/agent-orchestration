import assert from "node:assert/strict";
import test from "node:test";

import {
  assertParity,
  ghStub,
  NOW,
  plan,
  PREFERENCE,
  row,
} from "../../../tooling/parity/board-reconcile-fixture.ts";

const OLD = "2026-03-01T00:00:00Z";
const SIGNAL = "example:worker:retry";
const CLOSED_SIGNAL = "example:worker:cache";
const ledger = (rows: Record<string, unknown>[]): string =>
  rows.map((entry) => JSON.stringify({ ts: "2026-03-19T10:00:00+00:00", ...entry })).join("\n") +
  "\n";

void test("board reconciliation ranks a ledger issue, a ref and open and closed signatures", () => {
  const gh = ghStub(`
const payload = (nodes) => ({ nodes, pageInfo: { hasNextPage: false, endCursor: null } });
const marker = (sig) => "<!-- orch:friction-signature " + sig + " -->";
const make = (number, issueState, body) => ({ number, issueState, createdAt: "${OLD}", body });
if (q.includes("issueOrPullRequest")) {
  const entries = Object.fromEntries([...q.matchAll(/r(\\d+):issueOrPullRequest/g)].map(([, n]) =>
    ["r" + n, make(Number(n), "OPEN", "Priority: P3")]));
  console.log(JSON.stringify({ data: { repository: entries } }));
} else if (q.includes("states:OPEN")) {
  if (!args.some((arg) => arg.startsWith("search=repo:") && arg.endsWith("closed:>=2026-03-19")))
    process.exit(1);
  console.log(JSON.stringify({ data: {
    repository: { issues: payload([make(2, "OPEN", marker("${SIGNAL}"))]) },
    search: payload([{ ...make(3, "CLOSED", marker("${CLOSED_SIGNAL}")), closedAt: "2026-03-18T00:00:00Z" }]),
  } }));
} else process.exit(1);
`);
  const plans = { "sample.md": plan("sample/widgets", [row("item", "pending", "#1")]) };
  const entries = ledger([
    { event: "failure", issue: "1", repo: "widgets", run_id: "one", severity: "P0" },
    { event: "failure", ref: "sample/widgets#1", repo: "widgets", run_id: "two", severity: "P0" },
    { event: "gate", issue: "sample/widgets#4" },
    { event: "friction", signature: SIGNAL, repo: "widgets", ref: "repair", run_id: "three" },
    {
      event: "friction",
      signature: CLOSED_SIGNAL,
      repo: "widgets",
      ref: "refresh",
      run_id: "four",
    },
  ]);
  for (const args of [[], ["--reconcile"], ["--forge-repo", "sample/widgets"]]) {
    const out = assertParity(
      [...args, "--now", NOW],
      {
        assets: PREFERENCE,
        plans,
        ledger: entries,
        gh,
      },
      args.join(" "),
    );
    assert.ok(out.includes("recurring: https://github.com/sample/widgets/issues/1 | 2 occurrence"));
    assert.ok(out.includes("recurring: example:worker:cache | 1 occurrence"));
  }
});

void test("board includes four signature-repository notices and one aggregated ledger-issue notice", () => {
  const repos = ["sample/alpha", "sample/beta", "sample/gamma", "sample/delta"];
  const plans = Object.fromEntries(
    repos.map((repo, index) => [
      `plan-${index}.md`,
      plan(repo, [row("item", "pending", "")], "- Owner thread: owner-1"),
    ]),
  );
  const rows = ledger([
    { event: "gate", issue: "sample/alpha#31" },
    { event: "dispatch", issue: "sample/beta#12" },
    { event: "select", signature: SIGNAL },
    { event: "review-round", issue: "45", repo: "old-delta" },
    { event: "gate", issue: "sample/alpha#2" },
    { event: "gate", issue: "sample/alpha#99", ts: "2026-03-21T13:00:00+00:00" },
  ]);
  const assets = `version: 1
preferences:
  board: {reconcile: true}
  ledger: {repo_aliases: {old-delta: delta}}
`;
  for (const args of [
    ["--mine", "owner-1"],
    ["--mine", "owner-1", "--full"],
  ]) {
    assertNotices(
      assertParity([...args, "--now", NOW], { assets, plans, ledger: rows }, args.join(" ")),
    );
  }
  assertNotices(
    assertParity(
      ["--reconcile", "--now", NOW],
      { plans, archivedLedger: rows.replace("old-delta", "delta") },
      "archived ledger without assets",
    ),
  );

  function assertNotices(out: string) {
    assert.deepEqual(
      out.split("\n").filter((line) => line.startsWith("note: forge reconciliation")),
      [
        ...[...repos].sort().map((repo) => `note: forge reconciliation incomplete for ${repo}`),
        "note: forge reconciliation incomplete for sample/alpha#2, sample/alpha#31, sample/beta#12, sample/delta#45",
      ],
    );
  }
});
