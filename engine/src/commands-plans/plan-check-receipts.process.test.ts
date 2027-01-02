import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { runPlanCheck } from "./plan-check.ts";
import type { PlansEnv } from "./types.ts";

const key1 = "launch-" + "a".repeat(32);

function withEnv(fn: (ctx: { work: string; env: PlansEnv }) => void) {
  const dir = mkdtempSync(join(tmpdir(), "plan-check-receipts-"));
  const home = join(dir, "home");
  const work = join(dir, "work");
  mkdirSync(home);
  mkdirSync(work);
  const env: PlansEnv = { cwd: work, assetsPath: join(home, "assets.yaml"), home, repoRoot: work };
  try {
    fn({ work, env });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const validPlan = [
  "# Plan",
  "",
  "## Current state",
  "",
  "| ID | Item | State | Needs owner |",
  "| --- | --- | --- | --- |",
  "| i-live | Live | in progress | no |",
  "",
].join("\n");

void test("plan-check warns on live orphan receipt naming receipt key, item id, and remediation", () => {
  withEnv(({ work, env }) => {
    const plan = join(work, "p.md");
    writeFileSync(plan, validPlan);
    writeFileSync(
      plan + ".dispatch.json",
      JSON.stringify({
        [key1]: { item: "i-gone", step: "impl", state: "running", thread: "t1" },
      }),
    );
    const res = runPlanCheck(["p.md"], env);
    assert.equal(res.status, "handled");
    assert.equal(res.exitCode, 0, res.stdout);
    assert.ok(res.stdout.includes(`warn: orphan dispatch receipt ${key1}`), res.stdout);
    assert.ok(res.stdout.includes("missing item i-gone"), res.stdout);
    assert.ok(res.stdout.includes("action: "), res.stdout);
    assert.ok(res.stdout.includes("restore item i-gone"), res.stdout);
    assert.ok(res.stdout.includes(`retire receipt ${key1}`), res.stdout);
  });
});

void test("plan-check stays quiet when receipt is retired or item exists", () => {
  withEnv(({ work, env }) => {
    const plan = join(work, "p.md");
    writeFileSync(plan, validPlan);
    writeFileSync(
      plan + ".dispatch.json",
      JSON.stringify({
        [key1]: { item: "i-live", step: "impl", state: "running", thread: "t1" },
        ["launch-" + "b".repeat(32)]: {
          item: "i-gone",
          step: "impl",
          state: "running",
          thread: "t2",
          retired: "item closed",
        },
      }),
    );
    const res = runPlanCheck(["p.md"], env);
    assert.equal(res.status, "handled");
    assert.equal(res.exitCode, 0, res.stdout);
    assert.ok(!res.stdout.includes("warn:"), res.stdout);
    assert.ok(res.stdout.includes("action: ok;"), res.stdout);
  });
});

void test("plan-check does not flag a receipt for a valid ID | State | Branch table without Needs owner", () => {
  withEnv(({ work, env }) => {
    const plan = join(work, "no-owner.md");
    writeFileSync(
      plan,
      [
        "## Current state",
        "",
        "| ID | State | Branch |",
        "| --- | --- | --- |",
        "| i-live | in progress | topic |",
        "",
      ].join("\n"),
    );
    writeFileSync(
      plan + ".dispatch.json",
      JSON.stringify({
        [key1]: { item: "i-live", step: "impl", state: "running", thread: "t1" },
      }),
    );
    const res = runPlanCheck(["no-owner.md"], env);
    assert.equal(res.status, "handled");
    assert.equal(res.exitCode, 0, res.stdout);
    assert.ok(!res.stdout.includes("orphan dispatch receipt"), res.stdout);
  });
});

void test("plan-check keeps exit code 0 in both plain and --multi-item modes on valid plan with orphan or bad sidecar", () => {
  withEnv(({ work, env }) => {
    const plan = join(work, "board.md");
    writeFileSync(plan, validPlan);
    writeFileSync(
      plan + ".dispatch.json",
      JSON.stringify({
        [key1]: { item: "i-gone", step: "impl", state: "running", thread: "t1" },
      }),
    );
    for (const args of [["board.md"], ["board.md", "--multi-item", "--plans-dir", "."]]) {
      const res = runPlanCheck(args, env);
      assert.equal(res.status, "handled");
      assert.equal(res.exitCode, 0, `${args.join(" ")}: ${res.stdout}`);
      assert.ok(res.stdout.includes(`warn: orphan dispatch receipt ${key1}`), res.stdout);
      assert.ok(res.stdout.includes("action: "), res.stdout);
    }

    writeFileSync(plan + ".dispatch.json", "{broken");
    for (const args of [["board.md"], ["board.md", "--multi-item", "--plans-dir", "."]]) {
      const res = runPlanCheck(args, env);
      assert.equal(res.status, "handled");
      assert.equal(res.exitCode, 0, `${args.join(" ")}: ${res.stdout}`);
      assert.ok(
        res.stdout.includes("warn: dispatch receipts file board.md.dispatch.json"),
        res.stdout,
      );
    }
  });
});

void test("plan-check warns locally on sidecar lstat error (ENAMETOOLONG) instead of deferring", () => {
  withEnv(({ work, env }) => {
    const name = "p".repeat(244) + ".md";
    const plan = join(work, name);
    writeFileSync(plan, validPlan);
    const res = runPlanCheck([name], env);
    assert.equal(res.status, "handled");
    assert.equal(res.exitCode, 0, res.stdout);
    assert.ok(res.stdout.includes("warn: dispatch receipts file"), res.stdout);
    assert.ok(res.stdout.includes("could not stat dispatch receipts"), res.stdout);
  });
});

void test("plan-check warns instead of swallowing unreadable or non-regular .dispatch.json", () => {
  withEnv(({ work, env }) => {
    const plan = join(work, "p.md");
    writeFileSync(plan, validPlan);
    writeFileSync(plan + ".dispatch.json", "{broken");
    const badJson = runPlanCheck(["p.md"], env);
    assert.equal(badJson.status, "handled");
    assert.equal(badJson.exitCode, 0, badJson.stdout);
    assert.ok(
      badJson.stdout.includes("warn: dispatch receipts file p.md.dispatch.json"),
      badJson.stdout,
    );

    const symPlan = join(work, "sym.md");
    writeFileSync(symPlan, validPlan);
    const target = join(work, "target.json");
    writeFileSync(target, "{}");
    symlinkSync(target, symPlan + ".dispatch.json");
    const symRes = runPlanCheck(["sym.md"], env);
    assert.equal(symRes.status, "handled");
    assert.equal(symRes.exitCode, 0, symRes.stdout);
    assert.ok(
      symRes.stdout.includes(
        "warn: dispatch receipts file sym.md.dispatch.json is not a regular file",
      ),
      symRes.stdout,
    );
  });
});
