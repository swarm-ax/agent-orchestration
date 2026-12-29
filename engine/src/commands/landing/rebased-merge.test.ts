// Autonomous tests for rebased merge preservation and post-cap full verification receipts.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { test } from "node:test";

import { spawnExec } from "../../core/entry.ts";
import { parseYaml, type YamlMap } from "../../core/yaml.ts";
import { implementationRounds } from "../../outcomes/entry.ts";
import { acceptedUpdate, capRebaseReceipt, numberedRounds, reviewGit } from "../review/entry.ts";
import { automatic, mergeUpdate, preserves } from "./replay-probe.ts";
import { VersionObservation } from "./version-observation.ts";

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.invalid",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.invalid",
  GIT_AUTHOR_DATE: "2026-11-20T00:00:00Z",
  GIT_COMMITTER_DATE: "2026-11-20T00:00:00Z",
};

const TMP_BASE = process.env.TMPDIR ?? "/tmp";

function makeRebasedMergeRepo() {
  const dir = mkdtempSync(`${TMP_BASE}/rebased-merge-`);
  const run = (...args: string[]) =>
    execFileSync("git", ["-C", dir, ...args], { env: GIT_ENV, encoding: "utf8" }).trim();
  run("init", "-q", "-b", "main");
  writeFileSync(`${dir}/base.txt`, "base\n");
  writeFileSync(`${dir}/feature.txt`, "init\n");
  run("add", "-A");
  run("commit", "-qm", "base");
  const base = run("rev-parse", "HEAD");

  run("checkout", "-qb", "feature", base);
  writeFileSync(`${dir}/feature.txt`, "feature change\n");
  run("commit", "-qam", "feature commit");
  const head = run("rev-parse", "HEAD");

  run("checkout", "-q", "main");
  writeFileSync(`${dir}/upstream1.txt`, "u1\n");
  run("add", "upstream1.txt");
  run("commit", "-qm", "upstream 1");
  const oldBase = run("rev-parse", "HEAD");

  run("checkout", "-q", "feature");
  run("merge", "--no-ff", "-qm", "merge oldBase", oldBase);
  const merge = run("rev-parse", "HEAD");

  run("checkout", "-q", "main");
  writeFileSync(`${dir}/upstream2.txt`, "u2\n");
  run("add", "upstream2.txt");
  run("commit", "-qm", "upstream 2");
  const tip = run("rev-parse", "HEAD");

  run("checkout", "-q", "--detach", merge);
  run("rebase", "--onto", tip, oldBase, merge);
  const rebased = run("rev-parse", "HEAD");

  return { dir, run, base, head, oldBase, merge, tip, rebased };
}

void test("only a clean two-parent base merge preserves the patch across rebase", () => {
  const fx = makeRebasedMergeRepo();
  try {
    const git = reviewGit(spawnExec, { cwd: fx.dir, env: GIT_ENV });
    const obs = new VersionObservation(git, fx.dir, "EX-7");

    assert.equal(
      automatic(git, { base: fx.base, head: fx.head }, { base: fx.oldBase, head: fx.merge }),
      true,
    );
    assert.equal(
      preserves(git, { base: fx.oldBase, head: fx.merge }, { base: fx.tip, head: fx.rebased }),
      true,
    );
    assert.equal(
      obs.transition({ base: fx.oldBase, head: fx.merge }, fx.tip, fx.rebased).kind,
      "base-update-preserving-patch",
    );

    // Wrong base (original base instead of oldBase) is not a valid mergeUpdate for oldBase..merge.
    assert.equal(
      mergeUpdate(git, { base: fx.base, head: fx.head }, { base: fx.base, head: fx.merge }),
      false,
    );

    // Three-parent octopus commit is rejected by mergeUpdate and automatic.
    const tree = fx.run("rev-parse", `${fx.oldBase}^{tree}`);
    const octopus = fx.run(
      "commit-tree",
      tree,
      "-p",
      fx.head,
      "-p",
      fx.oldBase,
      "-p",
      fx.tip,
      "-m",
      "octopus",
    );
    assert.equal(
      mergeUpdate(git, { base: fx.base, head: fx.head }, { base: fx.oldBase, head: octopus }),
      false,
    );
    assert.equal(
      automatic(git, { base: fx.base, head: fx.head }, { base: fx.oldBase, head: octopus }),
      false,
    );

    // Evil merge introducing extra content fails automatic and reports patch-changed on rebase.
    fx.run("checkout", "-q", "--detach", fx.merge);
    writeFileSync(`${fx.dir}/extra.txt`, "evil merge content\n");
    fx.run("add", "extra.txt");
    fx.run("commit", "--amend", "--no-edit", "-q");
    const evil = fx.run("rev-parse", "HEAD");
    assert.equal(
      automatic(git, { base: fx.base, head: fx.head }, { base: fx.oldBase, head: evil }),
      false,
    );
    assert.equal(
      obs.transition({ base: fx.oldBase, head: evil }, fx.tip, fx.rebased).kind,
      "patch-changed",
    );
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

void test("full rebase verification receipt is excluded from ordinary rounds and requires exact updated range", () => {
  const dir = mkdtempSync(`${TMP_BASE}/rebased-cap-`);
  try {
    const catalogPath = `${dir}/catalog.yaml`;
    const assetsPath = `${dir}/assets.yaml`;
    writeFileSync(
      catalogPath,
      [
        "models:",
        "  - id: engine-a",
        "    family: family-a",
        "    provider: pool-a",
        "  - id: engine-b",
        "    family: family-b",
        "    provider: pool-b",
      ].join("\n") + "\n",
    );
    const assetsYaml = "providers:\n  - id: pool-a\n  - id: pool-b\n";
    writeFileSync(assetsPath, assetsYaml);
    const assets = parseYaml(assetsYaml) as YamlMap;

    const oldBase = "1".repeat(40);
    const merge = "2".repeat(40);
    const tip = "3".repeat(40);
    const rebased = "4".repeat(40);
    const head = "5".repeat(40);

    const final = {
      base: oldBase,
      head: merge,
      run_id: "original",
      implementer: "engine-a",
      cap_decision: "land",
    };
    const receipt = {
      base: tip,
      head: rebased,
      ref: "EX-7",
      repo: "example",
      run_id: "fresh",
      role: "reviewer",
      provider: "pool-b",
      model: "engine-b",
      family: "family-b",
      author_family: "family-a",
      relation: "cross-family",
      effort: "high",
      implementer: "engine-a",
      dirty: false,
      result: "clean",
      evidence: ["review:passed"],
      full_rebase: true,
      cap_decision: "land",
    };

    assert.equal(capRebaseReceipt(receipt), true);
    assert.equal(numberedRounds([final, receipt], { round_counting: "patch" }).at(-1), 0);
    assert.deepEqual(
      implementationRounds([
        { stamp: 0, row: final },
        { stamp: 1, row: receipt },
      ]),
      [[final]],
    );

    const baseInput = {
      final,
      base: tip,
      head: rebased,
      item: false,
      ref: "EX-7",
      repo: "example",
      ledgerPath: null,
      required: true,
      risk: "high",
      discovery: { available: ["pool-b:engine-b"] },
      assets,
      options: { cross_family_high_risk: true, scoped_cross_family_requirement: null },
      parsed: { "Review-options": { cross_family_high_risk: true } },
      now: { ms: Date.UTC(2026, 10, 20), offsetMinutes: 0 },
      catalogPath,
      assetsPath,
    };
    const ports = {
      shadowMatch: (_row: Record<string, unknown>, admitted: boolean) => admitted,
      selectedReview: (row: Record<string, unknown>, prior: Record<string, unknown>) =>
        row.run_id !== prior.run_id &&
        row.role === "reviewer" &&
        row.dirty === false &&
        row.result === "clean" &&
        row.delta_from === undefined &&
        row.scope === undefined,
      scopeRows: () => [],
      observeDecision: () => undefined,
    };

    assert.equal(
      acceptedUpdate({ ...baseInput, rounds: [final, receipt] }, ports)?.run_id,
      "fresh",
    );

    const invalidChanges: Record<string, unknown>[] = [
      { run_id: "original" },
      { role: null },
      { dirty: true },
      { delta_from: head },
      { scope: "merge-resolution" },
      { result: "findings" },
      { full_rebase: false },
      { cap_decision: "close-and-redesign" },
      { base: oldBase },
      { head: tip },
      { head: merge },
      { head },
    ];
    for (const change of invalidChanges) {
      const candidate = { ...receipt, ...change };
      assert.equal(
        acceptedUpdate({ ...baseInput, rounds: [final, candidate] }, ports),
        undefined,
        JSON.stringify(change),
      );
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
