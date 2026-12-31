// Autonomous tests for rebased merge preservation and post-cap full verification receipts.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { test } from "node:test";

import { parseYaml, spawnExec, type YamlMap } from "../../core/entry.ts";
import { implementationRounds } from "../../outcomes/entry.ts";
import {
  capFlow,
  capRebaseReceipt,
  numberedRounds,
  patchHold,
  reviewGit,
} from "../review/entry.ts";
import { droppedBaseMerge, selectedReview, VersionObservation } from "./entry-l4b.ts";
import { pyJsonLoads, type PyObject } from "./forge/py-json.ts";
import { automatic, preserves } from "./replay-probe.ts";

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
  run("merge", "--no-ff", "-qm", "merge tip", tip);
  const second = run("rev-parse", "HEAD");

  run("checkout", "-q", "--detach", merge);
  run("rebase", "--onto", tip, oldBase, merge);
  const rebased = run("rev-parse", "HEAD");

  return { dir, run, base, head, oldBase, merge, tip, second, rebased };
}

void test("only one clean old-base merge can disappear across rebase (droppedBaseMerge + preserves)", () => {
  const fx = makeRebasedMergeRepo();
  try {
    const git = reviewGit(spawnExec, { cwd: fx.dir, env: GIT_ENV });
    const obs = new VersionObservation(git, fx.dir, "EX-7");

    assert.equal(droppedBaseMerge(git, fx.oldBase, new Set([fx.merge]), new Set()), true);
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

    // Duplicate old-base merge: dropping >1 merge is rejected.
    const duplicate = fx.run(
      "commit-tree",
      `${fx.merge}^{tree}`,
      "-p",
      fx.head,
      "-p",
      fx.oldBase,
      "-m",
      "Again",
    );
    assert.equal(
      droppedBaseMerge(git, fx.oldBase, new Set([fx.merge, duplicate]), new Set()),
      false,
    );

    // Added merge or wrong base is rejected.
    assert.equal(
      droppedBaseMerge(git, fx.oldBase, new Set([fx.merge]), new Set([fx.second])),
      false,
    );
    assert.equal(droppedBaseMerge(git, fx.base, new Set([fx.merge]), new Set()), false);

    // Non-branch-update parent shapes (first parent is ancestor of base, or 3-parent octopus) are rejected.
    const tree = fx.run("rev-parse", `${fx.oldBase}^{tree}`);
    const baseOnly = fx.run(
      "commit-tree",
      tree,
      "-p",
      fx.base,
      "-p",
      fx.oldBase,
      "-m",
      "Base only",
    );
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
      "Octopus",
    );
    assert.equal(droppedBaseMerge(git, fx.oldBase, new Set([baseOnly]), new Set()), false);
    assert.equal(droppedBaseMerge(git, fx.oldBase, new Set([octopus]), new Set()), false);

    // Evil merge introducing extra content fails droppedBaseMerge, automatic, and VersionObservation.
    fx.run("checkout", "-q", "--detach", fx.merge);
    writeFileSync(`${fx.dir}/extra.txt`, "evil merge content\n");
    fx.run("add", "extra.txt");
    fx.run("commit", "--amend", "--no-edit", "-q");
    const evil = fx.run("rev-parse", "HEAD");
    assert.equal(droppedBaseMerge(git, fx.oldBase, new Set([evil]), new Set()), false);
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

void test("checkCapRebase derives full_rebase and real selectedReview rejects invalid candidates", () => {
  const fx = makeRebasedMergeRepo();
  try {
    const git = reviewGit(spawnExec, { cwd: fx.dir, env: GIT_ENV });
    const catalogPath = `${fx.dir}/catalog.yaml`;
    const assetsPath = `${fx.dir}/assets.yaml`;
    const ledgerPath = `${fx.dir}/ledger.jsonl`;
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

    const final = {
      event: "review-round",
      base: fx.oldBase,
      head: fx.merge,
      ref: "EX-7",
      repo: "example",
      run_id: "original",
      implementer: "engine-a",
      cap_decision: "land",
    };
    const review = {
      base: fx.tip,
      head: fx.rebased,
      ref: "EX-7",
      repo: "example",
      run_id: "fresh",
      role: "reviewer",
      provider: "pool-b",
      model: "engine-b",
      effort: "high",
      implementer: "engine-a",
      dirty: false,
      result: "clean",
    };

    // Exercise the wired production capFlow(...).checkCapRebase hook (node-cap-ports.ts -> node-cap-step.ts).
    const hooks = capFlow(
      { a: { repo_dir: fx.dir }, root: fx.dir, repo: "example", env: GIT_ENV, git },
      {
        path: ledgerPath,
        record: review,
        aliases: new Map<string, string>(),
        options: {},
      } as unknown as Parameters<typeof capFlow>[1],
      () => "retry",
      new Set(["example"]),
      { map: new Map(), text: "" },
      fx.dir,
    );
    const derived = hooks.checkCapRebase(review, final, [final]);
    assert.equal(typeof derived, "object", JSON.stringify(derived));
    const receipt: Record<string, unknown> = { ...review, ...(derived as Record<string, unknown>) };
    assert.equal(receipt.full_rebase, true);
    assert.equal(receipt.cap_decision, "land");
    assert.equal(capRebaseReceipt(receipt), true);
    assert.equal(numberedRounds([final, receipt], { round_counting: "patch" }).at(-1), 0);
    assert.deepEqual(
      implementationRounds([
        { stamp: 0, row: final },
        { stamp: 1, row: receipt },
      ]),
      [[final]],
    );

    const invalidCheckChanges: Record<string, unknown>[] = [
      { run_id: "original" },
      { role: null },
      { dirty: true },
      { delta_from: fx.head },
      { scope: "merge-resolution" },
      { base: fx.oldBase },
    ];
    for (const change of invalidCheckChanges) {
      const rejected = hooks.checkCapRebase({ ...review, ...change }, final, [final]);
      assert.equal(typeof rejected, "string", JSON.stringify(change));
    }
    const blocked = hooks.checkCapRebase({ ...review, result: "findings" }, final, [final]);
    assert.deepEqual(blocked, { full_rebase: true, cap_decision: "close-and-redesign" });
    assert.equal(capRebaseReceipt({ ...review, ...(blocked as Record<string, unknown>) }), false);
    for (const badRange of [{ head: fx.tip }, { head: fx.merge }, { head: fx.head }]) {
      const held = hooks.checkCapRebase({ ...review, ...badRange }, final, [final]);
      assert.equal(typeof held, "string", JSON.stringify(badRange));
      assert.ok(
        typeof held === "string" &&
          ["--close-and-redesign", "retry ", "--final-review"].some((flag) => held.includes(flag)),
        JSON.stringify(held),
      );
    }

    // Counterexample (R2-F1): clean rebase onto tip + extra commit adding file `g` changes the PR patch
    // after the cap, so the wired checkCapRebase rejects it via patchHold instead of returning land.
    fx.run("checkout", "-q", "--detach", fx.rebased);
    writeFileSync(`${fx.dir}/g`, "post-cap change\n");
    fx.run("add", "g");
    fx.run("commit", "-qm", "extra post-cap file g");
    const extraHead = fx.run("rev-parse", "HEAD");
    const changedPatchHold = hooks.checkCapRebase(
      { ...review, base: fx.tip, head: extraHead },
      final,
      [final],
    );
    assert.equal(typeof changedPatchHold, "string");
    assert.ok(
      (changedPatchHold as string).includes("the PR patch changed after the cap (g)"),
      JSON.stringify(changedPatchHold),
    );

    // Build ledger entries and invoke the real production selectedReview (no local stub).
    const rung = "pool-b:engine-b@high";
    const selectReceipt = {
      event: "select-receipt",
      repo: "example",
      ref: "EX-7",
      role: "reviewer",
      base: fx.tip,
      head: fx.rebased,
      run_id: "sel-1",
      rung,
    };
    const selectRow = {
      event: "select",
      repo: "example",
      ref: "EX-7",
      role: "reviewer",
      base: fx.tip,
      head: fx.rebased,
      run_id: "sel-1",
      worker_run: "fresh",
      provider: "pool-b",
      model: "engine-b",
      effort: "high",
      requested: rung,
      risk: "high",
      complexity: "standard",
    };
    const ledgerRows = [final, selectReceipt, selectRow];
    writeFileSync(ledgerPath, ledgerRows.map((row) => JSON.stringify(row)).join("\n") + "\n");
    const entries = ledgerRows.map((row, index): readonly [number, PyObject] => [
      index + 1,
      pyJsonLoads(JSON.stringify(row)) as PyObject,
    ]);
    const rc = {
      a: { available: "pool-b:engine-b", risk: "high" },
      git,
      entries,
      pre: {
        repoDir: fx.dir,
        assets,
        assetsPath,
        catalogPath,
        li: { target: { policy: {} } },
      },
      pol: {
        ledgerPath,
        lp: {
          repo: "example",
          ref: "EX-7",
          required: true,
          aliases: new Map<string, string>(),
          now: { ms: Date.UTC(2026, 10, 20), offsetMinutes: 0 },
          options: {
            max_rounds: 3,
            stop_on_regression: true,
            after_cap_blocking: ["security"],
            cross_family_high_risk: true,
            scoped_cross_family_requirement: null,
          },
        },
      },
    } as unknown as Parameters<typeof selectedReview>[0];

    assert.equal(selectedReview(rc, receipt, final), true);

    const invalidSelectedChanges: Record<string, unknown>[] = [
      { run_id: "original" },
      { role: null },
      { dirty: true },
      { delta_from: fx.head },
      { scope: "merge-resolution" },
      { result: "findings", cap_decision: undefined },
    ];
    for (const change of invalidSelectedChanges) {
      assert.equal(
        selectedReview(rc, { ...receipt, ...change }, final),
        false,
        JSON.stringify(change),
      );
    }

    // R3-F3: register select + select-receipt for pool-a:engine-a so binding() succeeds and
    // independent() itself rejects the non-independent same-family reviewer.
    const sameRung = "pool-a:engine-a@high";
    const sameRows = [
      final,
      { ...selectReceipt, run_id: "sel-2", rung: sameRung },
      {
        ...selectRow,
        run_id: "sel-2",
        worker_run: "same-family",
        provider: "pool-a",
        model: "engine-a",
        requested: sameRung,
      },
    ];
    const sameEntries = sameRows.map((row, index): readonly [number, PyObject] => [
      index + 1,
      pyJsonLoads(JSON.stringify(row)) as PyObject,
    ]);
    const sameFamilyRc = {
      ...rc,
      a: { available: "pool-a:engine-a,pool-b:engine-b", risk: "high" },
      entries: sameEntries,
      pol: {
        ...rc.pol,
        lp: {
          ...rc.pol.lp,
          options: { ...rc.pol.lp.options, cross_family_high_risk: "strict" },
        },
      },
    } as unknown as Parameters<typeof selectedReview>[0];
    assert.equal(
      selectedReview(
        sameFamilyRc,
        { ...receipt, run_id: "same-family", provider: "pool-a", model: "engine-a" },
        final,
      ),
      false,
    );
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

void test("R3-F1: patchHold defers on moved-base hunk-context edit + extra file while checkCapRebase rejects", () => {
  const fx = makeRebasedMergeRepo();
  try {
    const git = reviewGit(spawnExec, { cwd: fx.dir, env: GIT_ENV });
    const bigLines = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`);
    fx.run("checkout", "-q", "--detach", fx.base);
    writeFileSync(`${fx.dir}/big.txt`, bigLines.join("\n") + "\n");
    fx.run("add", "big.txt");
    fx.run("commit", "-qm", "add big.txt");
    const bigBase = fx.run("rev-parse", "HEAD");
    const prLines = [...bigLines];
    prLines[19] = "line 20 PR";
    writeFileSync(`${fx.dir}/big.txt`, prLines.join("\n") + "\n");
    fx.run("commit", "-qam", "PR edits line 20");
    const bigPrHead = fx.run("rev-parse", "HEAD");
    fx.run("checkout", "-q", "--detach", bigBase);
    const mainLines = [...bigLines];
    mainLines[21] = "line 22 main";
    writeFileSync(`${fx.dir}/big.txt`, mainLines.join("\n") + "\n");
    fx.run("commit", "-qam", "main edits line 22");
    const bigTip = fx.run("rev-parse", "HEAD");
    fx.run("checkout", "-q", "--detach", bigPrHead);
    fx.run("rebase", "--onto", bigTip, bigBase, bigPrHead);
    writeFileSync(`${fx.dir}/g`, "post-cap extra\n");
    fx.run("add", "g");
    fx.run("commit", "-qm", "extra post-cap file g on big.txt");
    const bigExtraHead = fx.run("rev-parse", "HEAD");

    const bigFinal = {
      event: "review-round",
      base: bigBase,
      head: bigPrHead,
      ref: "EX-7",
      repo: "example",
      run_id: "original",
      implementer: "engine-a",
      cap_decision: "land",
    };
    const bigReview = {
      base: bigTip,
      head: bigExtraHead,
      ref: "EX-7",
      repo: "example",
      run_id: "fresh",
      role: "reviewer",
      provider: "pool-b",
      model: "engine-b",
      effort: "high",
      implementer: "engine-a",
      dirty: false,
      result: "clean",
    };
    const bigHc = { a: { repo_dir: fx.dir }, root: fx.dir, repo: "example", env: GIT_ENV, git };
    // patchHold (review-round --cap path) defers to Python so Python reports `(big.txt, g)`.
    assert.throws(
      () => patchHold(bigHc, "EX-7", bigFinal, bigTip, bigExtraHead),
      (err: unknown) =>
        err instanceof Error &&
        err.message.includes("changed-base post-cap patch hold needs Python"),
    );
    // Wired checkCapRebase still rejects the changed-patch range natively.
    const hooks = capFlow(
      bigHc,
      {
        path: `${fx.dir}/ledger.jsonl`,
        record: bigReview,
        aliases: new Map<string, string>(),
        options: {},
      } as unknown as Parameters<typeof capFlow>[1],
      () => "retry",
      new Set(["example"]),
      { map: new Map(), text: "" },
      fx.dir,
    );
    const bigRebaseHold = hooks.checkCapRebase(bigReview, bigFinal, [bigFinal]);
    assert.equal(typeof bigRebaseHold, "string");
    assert.ok(
      (bigRebaseHold as string).includes("the PR patch changed after the cap (big.txt, g)"),
      JSON.stringify(bigRebaseHold),
    );
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});
