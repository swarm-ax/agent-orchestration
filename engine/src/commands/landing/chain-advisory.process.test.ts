// Local advisory holds must print evidence, plan and action in Python order.
// Explicit plans own their steps. Clean evidence stays silent.
// Short labels and unsupported followups hand off without locking or writing.
import assert from "node:assert/strict";
import { readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { landCheckCmd } from "./entry-p9b.ts";
import { cleanRow, git, makeRepoFixture, runPy } from "./node-compositor-fixture.test.ts";

void test("local chain advice follows evidence exactly once and leaves explicit plans intact", () => {
  const { dir, repo, assets, env, base, head } = makeRepoFixture(
    "## Orchestration\n- Repo-name: demo\n- Land: squash merge\n",
  );
  try {
    writeFileSync(
      assets,
      "preferences:\n  review:\n    cross_family_high_risk: false\n    chain_plan: advisory\n",
    );
    writeFileSync(
      join(dir, "home/.gitconfig"),
      '[filter "lfs"]\n  process = git-lfs filter-process\n  required = true\n',
    );
    writeFileSync(join(repo, "more"), "more");
    git(repo, ["add", "more"]);
    git(repo, ["commit", "-m", "more"]);
    const tip = git(repo, ["rev-parse", "HEAD"]);
    const ledger = join(dir, "state/l.jsonl");
    const args = (ref: string) => [
      "--repo",
      repo,
      "--ref",
      ref,
      "--risk",
      "low",
      "--base",
      base,
      "--head",
      tip,
      "--ledger",
      ledger,
      "--assets",
      assets,
    ];
    const ref = "item-7";
    const clean = cleanRow(ref, base, tip, "r");
    const rows = [undefined, clean, { ...clean, result: "findings" }, { ...clean, head }];
    for (const row of rows) {
      const data = row ? JSON.stringify(row) + "\n" : "";
      for (const extra of [[], ["--plan"]]) {
        const argv = [...args(ref), ...extra];
        writeFileSync(ledger, data);
        const expected = runPy(argv, repo, env);
        writeFileSync(ledger, data);
        const actual = landCheckCmd(argv, { cwd: repo, env });
        assert.deepEqual(actual, { status: "handled", ...expected });
        if (extra.length === 0)
          assert.equal(expected.stdout.split("review plan:").length, row === clean ? 1 : 2);
      }
    }
    for (const argv of [
      [...args("item-7"), "--clear-followup", "other"],
      args("PR-7"),
      [...args("#7"), "--plan"],
    ]) {
      const files = readdirSync(join(dir, "state"));
      const meter = { attempts: 0, waitMs: 0 };
      const before = readFileSync(ledger);
      const result = landCheckCmd(argv, { cwd: repo, env }, { meter, timedOut: false });
      assert.equal(result.status, "defer");
      assert.equal(meter.attempts, 0);
      assert.deepEqual(readdirSync(join(dir, "state")), files);
      assert.deepEqual(readFileSync(ledger), before);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
