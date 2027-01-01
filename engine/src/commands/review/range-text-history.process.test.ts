// Differential tests for --rebase-from with text-only history.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import {
  ORCH,
  TEMP,
  implRow,
  makeRepo,
  makeSandbox,
  readRows,
  rebaseArgs,
  revRow,
  seed,
  snapshot,
} from "../../../tooling/parity/fixtures/review-text-history.fixture.ts";
import type { Row } from "./entry.ts";
import { runReviewRoundCommand } from "./review-round-cli.ts";
import { LockMeter } from "./reviews-lock.ts";

const textPolicy = '{"text_only_paths":["notes.md"]}';

function compareTextHistory(
  r: ReturnType<typeof makeRepo>,
  label: string,
  history: readonly Row[],
  expected: number,
  route: "native" | "defer" = "native",
  gitBin?: string,
) {
  const ref = "text-carry";
  const text = seed([
    implRow(ref, r.base, r.head2),
    ...history,
    implRow(ref, r.newBase, r.rebased2),
  ]);
  const ts = makeSandbox(`${label}-native`, text);
  const py = makeSandbox(`${label}-oracle`, text);
  const args = (sb: typeof ts) => [
    ...rebaseArgs(ref, r.newBase, r.rebased2, `${r.base}..${r.head2}`),
    "--repo-dir",
    r.cwd,
    "--ledger",
    sb.ledger,
    "--catalog",
    sb.catalog,
    "--now",
    "2026-12-25T10:00:00Z",
  ];
  const norm = (output: string, sb: typeof ts) => output.replaceAll(sb.home, "<HOME>");
  const env = (sb: typeof ts) => ({
    ...sb.env,
    PATH: gitBin === undefined ? sb.env.PATH : gitBin + ":" + sb.env.PATH,
  });
  const checkout = snapshot(r.cwd);
  const oracle = spawnSync("python3", ["-B", ORCH, "review-round", ...args(py)], {
    cwd: r.cwd,
    env: env(py),
    encoding: "utf8",
  });
  assert.equal(oracle.status, expected, oracle.stdout + oracle.stderr);
  assert.deepEqual(snapshot(r.cwd), checkout, "oracle checkout and Git inventory");
  const home = snapshot(ts.home);
  const lockMeter = new LockMeter();
  const result = runReviewRoundCommand(args(ts), {
    cwd: r.cwd,
    home: ts.home,
    env: { ...env(ts), AO_ALLOW_PYTHON: "0" },
    lockMeter,
  });
  assert.deepEqual(snapshot(r.cwd), checkout, "checkout and Git inventory");
  if (route === "defer") {
    assert.deepEqual(result, {
      status: "defer",
      reason: "text_only_paths rebase history needs Python",
    });
    assert.deepEqual(snapshot(ts.home), home, "complete home, including locks and ledger");
    assert.equal(lockMeter.attempts, 0);
    return;
  }
  assert.deepEqual(
    result,
    {
      status: "handled",
      exitCode: oracle.status,
      stdout: oracle.stdout.replaceAll(py.home, ts.home),
      stderr: oracle.stderr.replaceAll(py.home, ts.home),
    },
    `${label}: ${norm(oracle.stdout, py)}`,
  );
  assert.deepEqual(readRows(ts.ledger), readRows(py.ledger));
  const lockNames = (path: string) =>
    snapshot(path)
      .map(([name]) => name)
      .filter((name) => typeof name === "string" && name.endsWith(".lock.sqlite"));
  assert.deepEqual(lockNames(ts.home), lockNames(py.home));
}

for (const [label, policy, notes, selected, expected, route] of [
  ["existing-exact", undefined, ["docs\n"], [1], 0, "native"],
  ["configured-exact", textPolicy, ["docs\n"], [1], 0, "native"],
  ["added-text", textPolicy, ["docs\n"], [0], 0, "native"],
  [
    "ordered-text",
    textPolicy,
    ["---\nkey: fixed\n---\na\n", "---\nkey: fixed\n---\nb\n"],
    [0, 1],
    0,
    "native",
  ],
  [
    "metadata-change",
    textPolicy,
    ["---\nkey: before\n---\na\n", "---\nkey: after\n---\nb\n"],
    [1],
    1,
    "defer",
  ],
  ["binary", textPolicy, ["binary\0file\n", "docs\n"], [1], 1, "defer"],
  ["outside-policy", '{"text_only_paths":["other.ts"]}', ["docs\n"], [0], 1, "defer"],
] as const) {
  void test(`text-only source history: ${label}`, () => {
    const r = makeRepo(spawnSync, label, policy, notes);
    const heads = [r.head1, ...r.oldNotes];
    const history = selected.map((index) =>
      revRow("text-carry", `r${index}`, r.base, heads[index] ?? ""),
    );
    compareTextHistory(r, label, history, expected, route);
  });
}
void test("text-only source history: changelog directory default", () => {
  const r = makeRepo(
    spawnSync,
    "fragment",
    '{"changelog_fragment_dir":"notes"}',
    ["- entry\n"],
    "notes/entry.md",
  );
  compareTextHistory(r, "fragment", [revRow("text-carry", "r1", r.base, r.head1)], 0);
});

void test("text-only source history: an implementer cannot review the carried prefix", () => {
  const r = makeRepo(spawnSync, "implementer", textPolicy);
  const ref = "text-carry";
  const complete = { ...implRow(ref, r.base, r.head1), event: "complete" };
  compareTextHistory(r, "implementer", [complete, revRow(ref, "impl-1", r.base, r.head1)], 1);
});
void test("text-only source history: unreadable diff leaves the native home untouched", () => {
  const r = makeRepo(spawnSync, "unreadable", textPolicy);
  const bin = join(TEMP, "unreadable-bin");
  mkdirSync(bin);
  // Inject the same failed historical read in both engines.
  writeFileSync(
    join(bin, "git"),
    `#!/bin/sh
case " $* " in
  *" diff --raw "*" ${r.head1} ${r.head2} -- "*) exit 128 ;;
esac
PATH=\${PATH#*:}
export PATH
exec git "$@"
`,
    { mode: 0o700 },
  );
  compareTextHistory(
    r,
    "unreadable",
    [revRow("text-carry", "r1", r.base, r.head1)],
    1,
    "defer",
    bin,
  );
});
