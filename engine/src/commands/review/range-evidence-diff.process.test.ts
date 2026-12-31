// NP-1c-2: differential parity tests comparing TS review-round range-evidence against Python.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import {
  ROOT,
  ORCH,
  makeRepo,
  makeSandbox,
  tailArgs,
  readRows,
  seed,
  implRow,
  revRow,
  pairs,
  rebaseArgv,
} from "../../../tooling/parity/fixtures/review-range.fixture.ts";
import { parseReviewRound } from "../shared/namespace.ts";
import { nodeRoundCapPorts, runReviewRound } from "./entry.ts";

function compareCase(
  label: string,
  cwd: string,
  seedText: string,
  argv: readonly string[],
  expectRc?: number,
  extra?: { maxRounds?: number; expectOut?: string; deferred?: string },
) {
  const maxR = extra?.maxRounds ?? 3;
  const [sbTs, sbPy] = [
    makeSandbox(`${label}-ts`, seedText, maxR),
    makeSandbox(`${label}-py`, seedText, maxR),
  ];
  const tsArgs = tailArgs(cwd, sbTs, argv);
  const parsed = parseReviewRound(["review-round", ...tsArgs], { cwd, home: sbTs.home });
  assert.equal(parsed.status, "ok", `${label}: ${JSON.stringify(parsed)}`);
  const out: string[] = [];
  const run = () =>
    runReviewRound(
      parsed.namespace,
      nodeRoundCapPorts(parsed.namespace, {
        env: { ...sbTs.env, AO_ALLOW_PYTHON: "0" },
        cwd,
        print: (l) => out.push(l),
      }),
    );
  let tsRc: number | null;
  let handoff: string | undefined;
  if (extra?.deferred !== undefined) {
    const files = () => readdirSync(sbTs.home, { recursive: true, encoding: "utf8" }).sort();
    const before = files();
    const reason = extra.deferred;
    assert.throws(run, (e: unknown) => e instanceof Error && e.message.includes(reason), label);
    assert.deepEqual(files(), before, label);
    assert.equal(readFileSync(sbTs.ledger, "utf8"), seedText, label);
    const cli = spawnSync(
      process.execPath,
      [join(ROOT, "engine/src/cli.ts"), "review-round", ...tsArgs],
      {
        cwd,
        env: { ...sbTs.env, AO_ENGINE: "ts" },
        encoding: "utf8",
      },
    );
    tsRc = cli.status;
    handoff = cli.stdout;
  } else tsRc = run();
  const py = spawnSync("python3", ["-B", ORCH, "review-round", ...tailArgs(cwd, sbPy, argv)], {
    cwd,
    env: { ...sbPy.env, AO_ENGINE: "python" },
    encoding: "utf8",
  });
  const norm = (text: string, sb: ReturnType<typeof makeSandbox>) =>
    text.replaceAll(sb.ledger, "<L>").replaceAll(sb.catalog, "<C>").replaceAll(sb.assets, "<A>");
  const tsStdout = norm(handoff ?? out.map((l) => `${l}\n`).join(""), sbTs);
  const pyStdout = norm(py.stdout, sbPy);
  assert.deepEqual(
    [tsRc, tsStdout],
    [py.status ?? 1, pyStdout],
    `${label}: stdout/rc mismatch (stderr=${py.stderr})`,
  );
  if (expectRc !== undefined) assert.equal(tsRc, expectRc, `${label}: expected rc=${expectRc}`);
  if (extra?.expectOut !== undefined)
    assert.ok(
      tsStdout.includes(extra.expectOut),
      `${label}: missing ${extra.expectOut}: ${tsStdout}`,
    );
  assert.deepEqual(readRows(sbTs.ledger), readRows(sbPy.ledger), `${label}: ledger rows mismatch`);
}

const complex = "complex historical rebase-from";
const nonExact = "non-exact historical rebase-from";
void test("NP-1c-2 differential parity against AO_ENGINE=python across rebase-from and delta-from scenarios", () => {
  const r = makeRepo("parity", spawnSync);
  const ref = "feat-201";
  const finding = { result: "findings", finding_classes: { security: 1 } };
  const rebaseBase = (
    runId: string,
    base: string,
    head: string,
    old: string,
    extra: string[] = [],
  ) => rebaseArgv(ref, runId, base, head, old, extra);
  const deltaBase = (head: string, extra: string[]) =>
    pairs(
      ["--ref", ref],
      ["--run-id", "r2"],
      ["--result", "clean"],
      ["--base", r.base],
      ["--head", head],
      ["--evidence", "ev2"],
    ).concat(extra);

  compareCase(
    "unreviewed",
    r.cwd,
    seed([implRow(ref, r.newBase, r.rebasedHead)]),
    rebaseBase("r2", r.newBase, r.rebasedHead, `${r.base}..${r.head1}`),
    1,
    { expectOut: "before using --rebase-from" },
  );
  compareCase(
    "rebase-clean",
    r.cwd,
    seed([
      implRow(ref, r.base, r.head1),
      revRow(ref, "r1", r.base, r.head1),
      implRow(ref, r.newBase, r.rebasedHead),
    ]),
    rebaseBase("r2", r.newBase, r.rebasedHead, `${r.base}..${r.head1}`),
  );
  compareCase(
    "rebase-delta-prefix",
    r.cwd,
    seed([
      implRow(ref, r.base, r.head1),
      revRow(ref, "r1", r.base, r.head1),
      implRow(ref, r.newBase, r.rebasedFix),
    ]),
    rebaseBase("r2", r.newBase, r.rebasedFix, `${r.base}..${r.head1}`, [
      "--delta-from",
      r.rebasedHead,
    ]),
  );
  compareCase(
    "rebase-resolves-rebased",
    r.cwd,
    seed([
      implRow(ref, r.base, r.head1),
      revRow(ref, "r1", r.base, r.head1, finding),
      implRow(ref, r.newBase, r.rebasedHead),
    ]),
    rebaseBase("r2", r.newBase, r.rebasedHead, `${r.base}..${r.head1}`, ["--resolves", "r1"]),
    1,
    { deferred: complex },
  );
  compareCase(
    "rebase-resolves-samebase",
    r.cwd,
    seed([
      implRow(ref, r.base, r.head1),
      revRow(ref, "r1", r.newBase, r.rebasedHead, finding),
      implRow(ref, r.newBase, r.rebasedHead),
    ]),
    rebaseBase("r2", r.newBase, r.rebasedHead, `${r.base}..${r.head1}`, ["--resolves", "r1"]),
    1,
    { deferred: complex },
  );
  compareCase(
    "rebase-dropped-commit",
    r.cwd,
    seed([
      implRow(ref, r.base, r.head2),
      revRow(ref, "r1", r.base, r.head2),
      implRow(ref, r.newBase, r.rebasedHead),
    ]),
    rebaseBase("r2", r.newBase, r.rebasedHead, `${r.base}..${r.head2}`),
  );
  compareCase(
    "rebase-unmatched-new",
    r.cwd,
    seed([
      implRow(ref, r.base, r.head1),
      revRow(ref, "r1", r.base, r.head1),
      implRow(ref, r.newBase, r.rebasedFix),
    ]),
    rebaseBase("r2", r.newBase, r.rebasedFix, `${r.base}..${r.head1}`),
  );
  compareCase(
    "rebase-missing-scope",
    r.cwd,
    seed([implRow(ref, r.base, r.head1), revRow(ref, "r1", r.base, r.head1)]),
    rebaseBase("r2", r.newBase, r.rebasedHead, `${r.base}..${r.head1}`),
  );
  compareCase(
    "delta-resolves-ok",
    r.cwd,
    seed([revRow(ref, "r1", r.base, r.head1, finding)]),
    deltaBase(r.head2, ["--delta-from", r.head1, "--resolves", "r1"]),
  );
  compareCase(
    "delta-resolves-empty",
    r.cwd,
    seed([revRow(ref, "r1", r.base, r.head1, finding)]),
    deltaBase(r.emptyHead, ["--delta-from", r.head1, "--resolves", "r1"]),
  );
  compareCase(
    "delta-resolves-unreviewed-merge",
    r.cwd,
    seed([revRow(ref, "r1", r.base, r.head1, finding)]),
    deltaBase(r.mergeSha, ["--delta-from", r.head1, "--resolves", "r1"]),
  );
  compareCase("delta-uncovered", r.cwd, "", deltaBase(r.head2, ["--delta-from", r.head1]));
  compareCase(
    "cross-range-outside",
    r.cwd,
    seed([revRow(ref, "r1", r.base, r.head1, finding)]),
    deltaBase(r.head2, ["--resolves", "r1"]),
  );
  compareCase(
    "cross-range-rebased-ok",
    r.cwd,
    seed([revRow(ref, "r1", r.base, r.head1, finding)]),
    [
      "--ref",
      ref,
      "--run-id",
      "r2",
      "--result",
      "clean",
      "--base",
      r.newBase,
      "--head",
      r.rebasedHead,
      "--resolves",
      "r1",
      "--evidence",
      "ev2",
    ],
  );
  compareCase(
    "pre-merge-ws-only-rejected",
    r.cwd,
    seed([
      revRow(ref, "r1", r.base, r.head1, finding),
      revRow(ref, "r-m", r.base, r.mergeSha, { delta_from: r.head1 }),
    ]),
    deltaBase(r.wsOnlyHead, ["--delta-from", r.mergeSha, "--resolves", "r1"]),
    1,
  );
  compareCase(
    "pre-merge-substantive-ok",
    r.cwd,
    seed([
      revRow(ref, "r1", r.base, r.head1, finding),
      revRow(ref, "r-m", r.base, r.mergeSha, { delta_from: r.head1 }),
    ]),
    deltaBase(r.substHead, ["--delta-from", r.mergeSha, "--resolves", "r1"]),
    0,
  );
  // F5: BOM-only change after pre-delta merge is substantive (TextDecoder ignoreBOM: true)
  compareCase(
    "f5-pre-merge-bom-only-ok",
    r.cwd,
    seed([
      revRow(ref, "r1", r.base, r.head1, finding),
      revRow(ref, "r-m", r.base, r.mergeSha, { delta_from: r.head1 }),
    ]),
    deltaBase(r.bomHead, ["--delta-from", r.mergeSha, "--resolves", "r1"]),
    0,
  );
  // F1: unresolved finding on delta predecessor must block --rebase-from (amend/re-review advice)
  compareCase(
    "f1-unresolved-delta-finding",
    r.cwd,
    seed([
      implRow(ref, r.base, r.head2),
      revRow(ref, "r1", r.base, r.head1, finding),
      revRow(ref, "r2", r.base, r.head2, { delta_from: r.head1 }),
      implRow(ref, r.newBase, r.rebasedH2),
    ]),
    rebaseBase("rx", r.newBase, r.rebasedH2, `${r.base}..${r.head2}`),
    1,
    { deferred: complex },
  );
  // F1/F3: late finding on delta predecessor after clean delta must block --rebase-from naming r3
  compareCase(
    "f1-late-delta-finding",
    r.cwd,
    seed([
      implRow(ref, r.base, r.head2),
      revRow(ref, "r1", r.base, r.head1, finding),
      revRow(ref, "r2", r.base, r.head2, { delta_from: r.head1, resolves: ["r1"] }),
      revRow(ref, "r3", r.base, r.head1, finding),
      implRow(ref, r.newBase, r.rebasedH2),
    ]),
    rebaseBase("rx", r.newBase, r.rebasedH2, `${r.base}..${r.head2}`),
    1,
    { deferred: complex, maxRounds: 10, expectOut: "r3" },
  );
  // F3: rebase after automatic merge under default chain_automatic_merges=True reads author from b0..h1
  compareCase(
    "f3-rebase-after-auto-merge",
    r.cwd,
    seed([
      implRow(ref, r.base, r.head1),
      revRow(ref, "r1", r.base, r.head1),
      implRow(ref, r.base2, r.rebasedFromAm),
    ]),
    rebaseBase("rx", r.base2, r.rebasedFromAm, `${r.newBase}..${r.autoMerge}`),
    0,
    { deferred: nonExact },
  );
  // F4: conflicting historical scope receipt on an earlier range-diff does not crash checkedRangeDiffs
  compareCase(
    "f4-conflicting-historical-scope",
    r.cwd,
    seed([
      implRow(ref, r.base, r.head1),
      revRow(ref, "r1", r.base, r.head1),
      implRow(ref, r.newBase, r.rebasedHead),
      { ...implRow(ref, r.newBase, r.rebasedHead), effort: "medium" },
      revRow(ref, "r-bad", r.newBase, r.rebasedHead, {
        scope: "range-diff",
        old_base: r.base,
        old_head: r.head1,
      }),
      implRow(ref, r.base2, r.rebasedFromAm),
    ]),
    rebaseBase("rx", r.base2, r.rebasedFromAm, `${r.base}..${r.head1}`),
    0,
    { deferred: complex },
  );
  // F7: earlier clean equivalent review stops counting after a later non-matching review (_ordered_coverage)
  compareCase(
    "f7-ordered-coverage-blocks-stale-equiv",
    r.cwd,
    seed([
      implRow(ref, r.base, r.head1),
      revRow(ref, "r1", r.base, r.head1),
      revRow(ref, "r2", r.base, r.head2, finding),
      implRow(ref, r.newBase, r.rebasedHead),
      implRow(ref, r.base2, r.rebasedFromAm),
    ]),
    rebaseBase("rx", r.base2, r.rebasedFromAm, `${r.newBase}..${r.rebasedHead}`),
    1,
    { deferred: complex },
  );
  // F7: automatic-merge variant (b0..h1 clean, then unrelated b0..h2 clean, then --rebase-from b1..am1)
  compareCase(
    "f7-ordered-coverage-blocks-stale-auto-merge",
    r.cwd,
    seed([
      implRow(ref, r.base, r.head1),
      revRow(ref, "r1", r.base, r.head1),
      revRow(ref, "r2", r.base, r.head2),
      implRow(ref, r.newBase, r.autoMerge),
      implRow(ref, r.base2, r.rebasedFromAm),
    ]),
    rebaseBase("rx", r.base2, r.rebasedFromAm, `${r.newBase}..${r.autoMerge}`),
    1,
    { deferred: nonExact },
  );
});

void test("F8: unbound review after matching range defers pre-lock (0 rows written) and matches Python", () => {
  const r = makeRepo("f8-unbound", spawnSync);
  const ref = "feat-202";
  const {
    base: _b,
    head: _h,
    ...unbound
  } = revRow(ref, "r2-unbound", r.base, r.head1, {
    ts: "2026-12-25T09:06:00+00:00",
  });
  const f8Seed = seed([
    implRow(ref, r.base, r.head1),
    revRow(ref, "r1", r.base, r.head1),
    unbound,
    implRow(ref, r.newBase, r.rebasedHead),
  ]);
  const f8Argv = rebaseArgv(ref, "rx", r.newBase, r.rebasedHead, `${r.base}..${r.head1}`);
  compareCase("f8", r.cwd, f8Seed, f8Argv, 1, {
    deferred: complex,
    expectOut: "record range evidence for the latest unbound review",
  });
});
