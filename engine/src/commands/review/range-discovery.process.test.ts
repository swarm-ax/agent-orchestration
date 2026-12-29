import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";

import {
  ORCH,
  makeRepo,
  makeSandbox,
  tailArgs,
  readRows,
  seed,
  implRow,
  revRow,
  rebaseArgv,
} from "../../../tooling/parity/fixtures/review-range.fixture.ts";
import type { Row } from "./entry.ts";
import { runReviewRoundCommand } from "./review-round-cli.ts";

// Both evidence routes use the same discovery decision before recording.
// No discovery or disabled policy: Python permits same-family evidence (native on the base).
// Empty, unknown/unrated or only the author's family: Python permits same-family evidence.
// Strict sees a rated alternative even when emergency-only. True sees only usable alternatives.
// A usable other family requires cross-family evidence on both the source and current range.
// Existing history and resolution deferrals above stay pre-lock, with no output or writes.
const DISCOVERY_CATALOG = `models:
  - { id: impl-a, family: fam-a, provider: p1, rating: 30, scores: { high: 30 } }
  - { id: rev-a, family: fam-a, provider: p2, rating: 90, scores: { high: 90 } }
  - { id: rev-b, family: fam-b, provider: p2, rating: 90, scores: { high: 90 } }
  - { id: below-floor, family: fam-b, provider: p2, rating: 53, scores: { high: 53 } }
  - { id: emergency, family: fam-b, provider: p2, rating: 90, scores: { high: 90 }, cost: emergency }
  - { id: unrated, family: fam-b, provider: p2, rating: unrated }
`;

function compareDiscovery(
  name: string,
  cwd: string,
  rows: readonly Row[],
  argv: readonly string[],
  expected: number,
) {
  const initial = seed(rows);
  const [ts, py] = ["ts", "py"].map((engine) =>
    makeSandbox(`${name}-${engine}`, initial, 3, DISCOVERY_CATALOG),
  ) as [ReturnType<typeof makeSandbox>, ReturnType<typeof makeSandbox>];
  const oracle = spawnSync("python3", ["-B", ORCH, "review-round", ...tailArgs(cwd, py, argv)], {
    cwd,
    env: { ...py.env, AO_ENGINE: "python" },
    encoding: "utf8",
  });
  assert.equal(oracle.stderr, "", name);
  assert.equal(oracle.status, expected, `${name}: oracle stdout: ${oracle.stdout}`);
  const got = runReviewRoundCommand(tailArgs(cwd, ts, argv), {
    cwd,
    home: ts.home,
    env: { ...ts.env, AO_ALLOW_PYTHON: "0" },
  });
  assert.equal(got.status, "handled", JSON.stringify(got));
  assert.deepEqual(
    [got.exitCode, got.stdout.replaceAll(ts.home, "<HOME>"), got.stderr],
    [oracle.status, oracle.stdout.replaceAll(py.home, "<HOME>"), oracle.stderr],
  );
  assert.deepEqual(readRows(ts.ledger), readRows(py.ledger));
  assert.equal(readRows(ts.ledger).length - rows.length, expected === 0 ? 1 : 0);
  if (expected !== 0) assert.equal(readFileSync(ts.ledger, "utf8"), initial);
  for (const sb of [ts, py]) assert.ok(existsSync(`${sb.ledger}.reviews.lock.sqlite`));
}

for (const mode of ["rebase", "merge"] as const) {
  for (const [label, policy, available, source, reviewer, expected] of [
    ["disabled", undefined, "p2:rev-a,p2:rev-b", "rev-a", "rev-a", 0],
    ["absent", "strict", undefined, "rev-a", "rev-a", 0],
    ["empty", "strict", "", "rev-a", "rev-a", 0],
    ["unknown", "strict", "p2:missing,p2:unrated", "rev-a", "rev-a", 0],
    ["strict-emergency-source-hold", "strict", "p2:rev-a,p2:emergency", "rev-a", "rev-b", 1],
    ["strict-current-hold", "strict", "p2:rev-a,p2:rev-b", "rev-b", "rev-a", 1],
    ["strict-cross-family-pass", "strict", "p2:rev-a,p2:rev-b", "rev-b", "rev-b", 0],
    ["usable-emergency-pass", true, "p2:rev-a,p2:emergency", "rev-a", "rev-a", 0],
    ["usable-current-hold", true, "p2:rev-a,p2:rev-b", "rev-b", "rev-a", 1],
    ["usable-low-floor-hold", true, "p2:rev-a,p2:below-floor", "rev-b", "rev-a", 1],
    ["usable-exact-floor-pass", true, "p2:rev-a,p2:below-floor", "rev-a", "rev-a", 0],
  ] as const) {
    const name = `discovery-${mode}-${label}`;
    void test(name, () => {
      const r = makeRepo(name, spawnSync, policy);
      const head = mode === "merge" ? r.mergedHead : r.rebasedHead;
      const ref = "discovery";
      const same = source === "rev-a";
      const rows = [
        implRow(ref, r.base, r.head1),
        revRow(ref, "r1", r.base, r.head1, {
          model: source,
          family: same ? "fam-a" : "fam-b",
          relation: same ? "same-family" : "cross-family",
        }),
        implRow(ref, r.newBase, head),
      ];
      if (label.startsWith("usable-") && label.includes("floor")) {
        const general = {
          event: "select-floor",
          repo: "demo",
          ref,
          role: "reviewer",
          complexity: "trivial",
        };
        if (label === "usable-exact-floor-pass")
          rows.push({ ...general, complexity: "frontier", base: r.newBase, head });
        rows.push(general);
      }
      const argv = rebaseArgv(ref, "r2", r.newBase, head, `${r.base}..${r.head1}`).map((arg) =>
        arg === "--rebase-from" && mode === "merge"
          ? "--merge-from"
          : arg === "p2:rev-b@high"
            ? `p2:${reviewer}@high`
            : arg,
      );
      if (available !== undefined) argv.push("--available", available);
      compareDiscovery(name, r.cwd, rows, argv, expected);
    });
  }
}
