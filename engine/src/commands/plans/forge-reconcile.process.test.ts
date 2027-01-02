import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import test from "node:test";

import {
  LATER,
  none,
  NOW,
  OLD,
  OPTIONS,
  reply,
  sandbox,
} from "../../../tooling/test-fixtures/plans-forge.fixture.ts";
import type { Exec } from "../../core/git-exec.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { admitBoardCache, saveBoardCache } from "../board/board-reconcile-lock.ts";
import { cachePath, type Instant } from "./forge-cache.ts";
import { applyIssueSignatures, readIssueSignatures } from "./forge-reconcile.ts";

/** `reconcile_issue_signatures` in the two halves `board --reconcile` runs. */
const reconcileIssueSignatures = (
  ctx: Parameters<typeof readIssueSignatures>[0],
  options: Parameters<typeof readIssueSignatures>[1],
  now: Instant,
  repos: Iterable<string>,
  oldest?: string,
) => {
  const { incomplete, seen } = readIssueSignatures(ctx, options, repos, oldest);
  if (seen.length === 0) return incomplete;
  admitBoardCache(cachePath(ctx), { reports: true, confirmed: () => true, staged: true });
  let unwritten = seen.map(([repo]) => repo);
  const { stored } = saveBoardCache(cachePath(ctx), (latest) => {
    const { cache, changed } = applyIssueSignatures(latest, seen, now, oldest);
    unwritten = changed;
    return changed.length > 0 ? cache : undefined;
  });
  if (!stored)
    for (const repo of unwritten) incomplete.add(`forge reconciliation incomplete for ${repo}`);
  return incomplete;
};

const SIG = "hold:land-check:ci";
const marker = `<!-- orch:friction-signature ${SIG} -->`;
const page = (nodes: unknown[], endCursor: string | null = null) => ({
  nodes,
  pageInfo: { hasNextPage: endCursor !== null, endCursor },
});

void test("reconcile stores signatures, closes vanished ones and pages both searches", (t) => {
  const cache =
    `{"o/r": {"1": {"state": "open", "signatures": ["${SIG}"], "ts": "${OLD}"}, ` +
    `"2": {"state": "closed", "ts": "${OLD}"}, "3": {"state": "open", "ts": "${LATER}"}}}\n`;
  const queries: string[][] = [];
  const open = { number: 3, issueState: "OPEN", createdAt: OLD, body: marker };
  const shut = { number: 7, issueState: "CLOSED", createdAt: OLD, closedAt: OLD, body: marker };
  const exec: Exec = ({ args }) => {
    queries.push(args.slice(10));
    if (queries.length === 1)
      return reply({
        data: { repository: { issues: page([open], "a") }, search: page([], "s") },
      });
    if (queries.length === 2)
      return reply({
        data: {
          repository: { issues: page([{ number: 9, createdAt: null, body: marker }]) },
        },
      });
    return reply({ data: { repository: { __typename: "Repository" }, search: page([shut]) } });
  };
  const { ctx, read } = sandbox(t, exec, cache);
  const missing = reconcileIssueSignatures(ctx, OPTIONS, NOW, ["o/r"], "2026-11-01");
  assert.deepEqual([...missing], []);
  const search =
    'search=repo:o/r is:issue is:closed in:body "orch:friction-signature" closed:>=2026-11-01';
  assert.deepEqual(queries, [
    ["-f", search],
    ["-f", "cursor=a"],
    ["-f", search, "-f", "searchCursor=s"],
  ]);
  assert.equal(
    read(),
    `{"o/r": {"1": {"state": "closed", "ts": "${NOW.iso}"}, ` +
      `"2": {"state": "closed", "ts": "${OLD}", "signature_unverified": false}, ` +
      `"3": {"state": "open", "ts": "${LATER}"}, ` +
      `"9": {"state": "open", "created_at": null, "signatures": ["${SIG}"], "priority_fields": {}, "ts": "${NOW.iso}"}, ` +
      `"7": {"state": "closed", "created_at": "${OLD}", "closed_at": "${OLD}", "signatures": ["${SIG}"], "ts": "${NOW.iso}"}}}\n`,
  );
});

void test("reconcile reports an unreadable forge and an unavailable search", (t) => {
  const exec: Exec = ({ args }) =>
    args.includes("name=down")
      ? { kind: "timeout" }
      : reply({
          data: { repository: { issues: page([]) }, search: null },
          errors: [{ path: ["search"] }],
        });
  const { ctx, path } = sandbox(t, exec);
  assert.deepEqual(
    [...reconcileIssueSignatures(ctx, OPTIONS, NOW, ["o/up", "o/down"], "2026-11-01")],
    [
      "forge reconciliation incomplete for o/down",
      "closed issue search unavailable for o/up; run orch.py board --reconcile --forge-repo o/up",
    ],
  );
  assert.equal(existsSync(path), false);
});

void test("an unreadable cache defers before the forge", (t) => {
  const { ctx, path } = sandbox(t, none, "{}");
  chmodSync(path, 0);
  if (process.getuid?.() !== 0)
    assert.throws(
      () => reconcileIssueSignatures(ctx, OPTIONS, NOW, ["o/r"]),
      pythonRegex("unreadable"),
    );
  rmSync(path);
  mkdirSync(path);
  assert.throws(() => reconcileIssueSignatures(ctx, OPTIONS, NOW, ["o/r"]), pythonRegex("regular"));
});

void test("reconcile rewrites a known repo under the cache lock", (t) => {
  const exec: Exec = () => reply({ data: { repository: { issues: page([]) } } });
  const { ctx, path, read } = sandbox(t, exec, '{"o/r": {}}');
  reconcileIssueSignatures(ctx, OPTIONS, NOW, ["o/r"]);
  assert.equal(read(), '{"o/r": {}}\n');
  assert.equal(existsSync(path + ".lock.sqlite"), true);
});

void test("reconcile rejects an entry date before the forge and the lock", (t) => {
  const cache = '{"o/r": {"1": {"state": "gone", "ts": "2026-12-28T13+00:00"}}}';
  const { ctx, path, read } = sandbox(t, none, cache);
  assert.throws(
    () => reconcileIssueSignatures(ctx, OPTIONS, NOW, ["o/r"]),
    pythonRegex("timestamp"),
  );
  assert.equal(read(), cache);
  assert.equal(existsSync(path + ".lock.sqlite"), false);
});

void test("reconcile defers when the forge cache directory cannot be written", (t) => {
  const exec: Exec = () => reply({ data: { repository: { issues: page([]) } } });
  const { ctx, path, read } = sandbox(t, exec, '{"o/r": {}}');
  if (process.getuid?.() === 0) return;
  chmodSync(dirname(path), 0o500);
  try {
    assert.throws(
      () => reconcileIssueSignatures(ctx, OPTIONS, NOW, ["o/r", "o/other"]),
      pythonRegex("forge cache lock needs Python"),
    );
    assert.equal(read(), '{"o/r": {}}');
    assert.equal(existsSync(path + ".lock.sqlite"), false);
  } finally {
    chmodSync(dirname(path), 0o700);
  }
});

void test("reconcile reports each repository it could not write", (t) => {
  const exec: Exec = () => reply({ data: { repository: { issues: page([]) } } });
  const { ctx, path } = sandbox(t, exec, '{"o/r": {}}');
  reconcileIssueSignatures(ctx, OPTIONS, NOW, ["o/r"]);
  if (process.getuid?.() === 0) return;
  chmodSync(dirname(path), 0o500);
  try {
    assert.deepEqual(
      [...reconcileIssueSignatures(ctx, OPTIONS, NOW, ["o/r", "o/other"])],
      ["forge reconciliation incomplete for o/r"],
    );
  } finally {
    chmodSync(dirname(path), 0o700);
  }
});
