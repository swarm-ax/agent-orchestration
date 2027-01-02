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
