// A1b end to end (Part of #617): Python's own review-round CLI records rounds that name their
// reviewer, and the bridge judges them with the independence reader over the same ledger. An
// eligible reviewer's clean round certifies; after a catalog edit, a same-family pair without its
// relation and an alias across families certify nothing, as land-check would not count them; an
// author's run certifies nothing, nor does a delta that only such a review covers, nor a round
// whose ref land-check cannot judge without a catalog it cannot read; and a --resolves counts only
// from a review of the round's range.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { gitEnv, temp } from "../landing/forge/merged-lineage-harness.process.test.ts";
import { afterPython, beforePython } from "./after-python.ts";
import { roundLineage } from "./entry.ts";
import { independenceReader } from "./independence.ts";
import { certified, paths, pr, rangeEnv, ranged, v4 } from "./round-e2e-harness.process.test.ts";

const orch = new URL("../../../../skills/agent-orchestration/scripts/orch.py", import.meta.url)
  .pathname;
const OPTIONS = { max_rounds: 3, stop_on_regression: false, after_cap_blocking: [] };
const catalog = (name: string, ...lines: string[]): string => {
  const path = join(temp, name);
  writeFileSync(path, ["models:", ...lines, ""].join("\n"));
  return path;
};
const IMPL = "  - {id: impl-x, family: f1}";
// The catalog the rounds are recorded under, and two edits of it the bridge may judge them under.
const OTHER = "  - {id: rev-z, family: f3}";
const RECORDED = catalog("a1b-recorded.yaml", IMPL, "  - {id: rev-y, family: f2}", OTHER);
const ONE_FAMILY = catalog("a1b-one-family.yaml", IMPL, "  - {id: rev-y, family: f1}", OTHER);
const ALIASED = catalog("a1b-aliased.yaml", IMPL, "  - {id: rev-y, family: f2, aliases: [impl-x]}");
const IDENTITY = ["--reviewer", "openai:rev-y@high", "--implementer", "impl-x"];

/** A checkout with a temp ledger and v4 store, Python's review-round in it, and the bridge. */
function bridged(name: string) {
  const checkout = pr(name);
  const ledger = join(temp, `${name}.jsonl`);
  const home = join(temp, `${name}-home`);
  mkdirSync(home);
  const report = join(home, "report.md");
  writeFileSync(report, "VERDICT: clean\n");
  const stateDb = v4(`${name}.sqlite`);
  const warned: string[] = [];
  const lineage = roundLineage(
    { ...gitEnv, AO_DAEMON_STATE_STORE: stateDb },
    () => 2,
    (line) => {
      warned.push(line);
    },
  )(checkout.cwd);
  const state = { HOME: home, XDG_STATE_HOME: join(home, "state"), AO_NO_DAEMON: "1" };
  const assets = join(home, "assets.yaml");
  /** Python records `argv` for `ref`; the bridge then judges its run under `judge`'s catalog. */
  const round = (ref: string, run: string, argv: readonly string[], judge = RECORDED) => {
    const mark = beforePython(ledger);
    const args = ["-B", orch, "review-round", "--ref", ref, "--run-id", run, ...argv];
    const all = [...args, "--catalog", RECORDED, "--repo-dir", checkout.cwd, "--ledger", ledger];
    const py = spawnSync("python3", all, { encoding: "utf8", env: rangeEnv(state) });
    assert.equal(py.status, 0, `${py.stdout}${py.stderr}`);
    const independence = independenceReader({ ledger, catalog: judge, assets });
    const ports = {
      options: () => OPTIONS,
      lineage: { ...lineage, certify: { ...lineage.certify, independence } },
    };
    afterPython(ledger, mark, { repo: "r", ref, runId: run }, ports);
  };
  const of = (ref: string) => certified(stateDb).filter(([, label]) => label === ref);
  return { checkout, ledger, report, warned, round, of };
}

void test("Python's identity rounds certify only when land-check would count their reviewer (A1b)", () => {
  const { checkout, ledger, report, warned, round, of } = bridged("a1b-identity");
  const { base, head } = checkout;
  const clean = ["--from-report", report, ...IDENTITY, ...ranged(base, head)];
  round("v1", "r1", clean);
  assert.deepEqual(
    of("v1"),
    paths.map((path) => ["r", "v1", path, `${head}?`]),
  );
  // The catalog now puts both models in one family: the round says cross-family, so land-check
  // disqualifies it. Then the reviewer becomes an alias of the implementer's model.
  round("v2", "r2", clean, ONE_FAMILY);
  round("v3", "r3", clean, ALIASED);
  // The implementer's own run records a clean review.
  const done = { event: "complete", role: "implementer", run_id: "a4", repo: "r", ref: "v4" };
  appendFileSync(ledger, `${JSON.stringify({ ...done, ts: "2026-12-23T00:00:00Z" })}\n`);
  round("v4", "a4", clean);
  assert.deepEqual([warned, of("v2"), of("v3"), of("v4")], [[], [], [], []]);
});

void test("a --resolves clears an earlier finding only from a review of the round's range (A1b)", () => {
  const { checkout, report, warned, round, of } = bridged("a1b-resolves");
  const { base, head: h1 } = checkout;
  const blocked = ["--result", "findings", "--finding-class", "security=1", ...IDENTITY];
  const fixed = (run: string) => ["--from-report", report, ...IDENTITY, "--resolves", run];
  // v5: f1 blocks on H1, and f2 resolves it on H1, the round's own range: f2 certifies.
  round("v5", "f1", [...blocked, ...ranged(base, h1)]);
  round("v5", "f2", [...fixed("f1"), ...ranged(base, h1)]);
  const at = (ref: string, head: string) => paths.map((path) => ["r", ref, path, `${head}?`]);
  assert.deepEqual(of("v5"), at("v5", h1));
  // v6: the same, then a clean round of H2 that resolves nothing. Only git tells whether
  // land-check takes g2's resolution of H1 for H2, so g1's finding stays open.
  round("v6", "g1", [...blocked, ...ranged(base, h1)]);
  round("v6", "g2", [...fixed("g1"), ...ranged(base, h1)]);
  checkout.write("lib/b.ts", "export const b = 1;\nexport const grown = 1;\n");
  const h2 = checkout.commit("v6 grows");
  round("v6", "g3", ["--from-report", report, ...IDENTITY, ...ranged(base, h2)]);
  assert.deepEqual([warned, of("v6")], [[], at("v6", h1)]);
});

void test("a delta that only a disqualified review covers certifies nothing (a1b-r1 F1)", () => {
  const { checkout, report, warned, round, of } = bridged("a1b-coverage");
  const { base, head: h1 } = checkout;
  // x1 reviews H1 cross-family as recorded; under the catalog the bridge judges it by, its pair
  // shares a family, so land-check disqualifies it and covers nothing with it.
  round("v7", "x1", ["--from-report", report, ...IDENTITY, ...ranged(base, h1)], ONE_FAMILY);
  checkout.write("lib/b.ts", "export const b = 1;\nexport const grown = 1;\n");
  const h2 = checkout.commit("v7 grows");
  // y1, a counted reviewer's delta from H1, covers H2 only through x1's review of H1.
  const counted = ["--reviewer", "openai:rev-z@high", "--implementer", "impl-x"];
  const delta = [...ranged(base, h2), "--delta-from", h1];
  round("v7", "y1", ["--from-report", report, ...counted, ...delta], ONE_FAMILY);
  assert.deepEqual([warned, of("v7")], [[], []]);
});

void test("an unreadable catalog land-check needs certifies nothing; rounds it does not need it for do (a1b-r2 F4)", () => {
  const { checkout, report, warned, round, of } = bridged("a1b-catalog");
  const { base, head } = checkout;
  const missing = join(temp, "a1b-missing.yaml");
  const plain = ["--from-report", report, ...ranged(base, head)];
  // The reviewer's repro: one names a counted pair, then the catalog goes, and two, a clean review
  // of the same range by a run that is no author's, names none. Land-check holds for a catalog.
  round("v8", "one", [...plain, ...IDENTITY], missing);
  round("v8", "two", plain, missing);
  const skipped = "certified blobs not recorded (the round's reviews could not be read)";
  assert.deepEqual(
    [warned.length, warned.every((line) => line.includes(skipped)), of("v8")],
    [2, true, []],
  );
  // Counterexamples: rounds without an identity certify with the catalog gone or present.
  round("v9", "p1", plain, missing);
  round("v10", "p2", plain);
  const at = (ref: string) => paths.map((path) => ["r", ref, path, `${head}?`]);
  assert.deepEqual([warned.length, of("v9"), of("v10")], [2, at("v9"), at("v10")]);
});
