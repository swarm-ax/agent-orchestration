import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { LockMeter } from "../review/reviews-lock.ts";
import { landCheckCmd } from "./entry-p9b.ts";
import { findings, ref, setup } from "./full-range-fixture.process.test.ts";
import { cleanRow, runPy } from "./node-compositor-fixture.test.ts";

function history(fx: ReturnType<typeof setup>, conflict: boolean, fix = true) {
  const { git, repo, env, ledger } = fx;
  const edit = (file: string, last: string) =>
    writeFileSync(
      join(repo, file),
      [...Array.from({ length: 29 }, (_, i) => "x" + String(i)), last, ""].join("\n"),
    );
  const commit = (message: string) => {
    git("commit", "-qam", message);
    return git("rev-parse", "HEAD");
  };
  edit("x", "x29");
  git("add", "x");
  const old = commit("original");
  edit("x", "reviewed");
  const prior = commit("change last line");
  const row = { ...cleanRow(ref, old, prior, "prior"), ...findings };
  writeFileSync(ledger, JSON.stringify(row) + "\n");

  git("checkout", "-qb", "upstream", old);
  git("mv", "x", "y");
  if (conflict) edit("y", "upstream");
  const base = commit("rename upstream");
  git("update-ref", "refs/remotes/origin/main", base);
  git("checkout", "-q", "feat");
  if (conflict) {
    const result = spawnSync("git", ["rebase", "upstream"], { cwd: repo, env, encoding: "utf8" });
    assert.equal(result.status, 1, result.stderr);
    assert.equal(git("diff", "--name-only", "--diff-filter=U"), "y");
    edit("y", "resolved");
    git("add", "y");
    git("-c", "core.editor=true", "rebase", "--continue");
  } else git("rebase", "-q", "upstream");
  assert.equal(git("rev-parse", "HEAD^"), base);
  if (fix) edit("y", "fixed");
  const head = fix ? commit("fix finding") : git("rev-parse", "HEAD");
  const exact = cleanRow(ref, base, head, "exact");
  writeFileSync(ledger, JSON.stringify(exact) + "\n", { flag: "a" });
  writeFileSync(
    join(dirname(ledger), "forge"),
    JSON.stringify({
      repo: "github.com/org/demo",
      target: ref,
      base,
      head,
      base_ref: "main",
      draft: false,
      merge_queue: false,
    }),
  );
  return { base, rows: [row, exact] };
}

function effects(ledger: string) {
  const dir = dirname(ledger);
  const receipt = join(dir, "receipt");
  return {
    rows: readFileSync(ledger, "utf8"),
    receipt: existsSync(receipt) ? (JSON.parse(readFileSync(receipt, "utf8")) as unknown) : null,
    locks: readdirSync(dir)
      .filter((name) => name.includes("lock"))
      .sort(),
  };
}

for (const policy of ["default", "merge.renames=true"]) {
  for (const conflict of [false, true]) {
    void test(`F9: full review after upstream rename and fix (${policy}, conflict=${String(conflict)})`, async (t) => {
      const fx = setup(t);
      const { repo, env, args, ledger, git } = fx;
      if (policy !== "default") git("config", "merge.renames", "true");
      history(fx, conflict);
      const before = effects(ledger);
      const meter = new LockMeter();
      const answer = landCheckCmd(args, { cwd: repo, env }, { meter, timedOut: false });
      const actual = effects(ledger);
      if (answer.status === "defer") {
        assert.equal(meter.attempts, 0, "handed over after attempting the reviews lock");
        assert.deepEqual(actual, before, "handed over after a lock or write");
      }
      for (const name of readdirSync(dirname(ledger))) {
        if (name === "receipt" || name.startsWith("ledger.jsonl."))
          rmSync(join(dirname(ledger), name), { recursive: true, force: true });
      }
      writeFileSync(ledger, before.rows);
      const py = runPy(args, repo, env);
      const expected = effects(ledger);
      assert.equal(py.exitCode, 0, py.stdout + py.stderr);
      assert.partialDeepStrictEqual(expected.receipt, {
        decision: "land",
        head: git("rev-parse", "HEAD"),
      });
      assert.equal(expected.rows, before.rows);
      // The native receipt is published under the ledger writer lock too; Python does not take it.
      const locks = [...expected.locks, "ledger.jsonl.write.lock.sqlite"].sort();
      await t.test("native approval and receipt match Python", () => {
        assert.deepEqual(
          { answer, ...actual },
          { answer: { status: "handled", ...py }, ...expected, locks },
        );
      });
    });
  }
}

void test("an unchanged patch across a rename still carries the prior finding", (t) => {
  const fx = setup(t);
  const { rows, base } = history(fx, false, false);
  fx.parity(rows, 3, base);
});
