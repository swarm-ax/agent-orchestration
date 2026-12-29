import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { readStable, readStableRetry } from "./files.ts";

function sandbox(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "ao-plan-files-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

void test("readStable still throws when the plan changes between its two stat calls", (t) => {
  const plan = join(sandbox(t), "plan.md");
  writeFileSync(plan, "before\n", "utf8");
  let mutated = false;
  assert.throws(
    () =>
      readStable(plan, (path) => {
        if (!mutated) {
          mutated = true;
          writeFileSync(path, "after concurrent write\n", "utf8");
        }
        return readFileSync(path);
      }),
    { message: "Markdown changed while being read" },
  );
  assert.equal(readFileSync(plan, "utf8"), "after concurrent write\n");
});

void test("readStableRetry recovers when the plan changes between reads on an earlier attempt", (t) => {
  const plan = join(sandbox(t), "plan.md");
  writeFileSync(plan, "initial\n", "utf8");
  let calls = 0;
  const result = readStableRetry(plan, (path) => {
    calls++;
    if (calls === 1) {
      writeFileSync(path, "updated concurrently\n", "utf8");
    }
    return readFileSync(path);
  });
  assert.equal(calls, 2);
  assert.equal(result.bytes.toString("utf8"), "updated concurrently\n");
});

void test("readStableRetry throws after exhausting attempts when the plan keeps changing", (t) => {
  const plan = join(sandbox(t), "plan.md");
  writeFileSync(plan, "v0\n", "utf8");
  let calls = 0;
  assert.throws(
    () =>
      readStableRetry(
        plan,
        (path) => {
          calls++;
          writeFileSync(path, `v${calls}-${"x".repeat(calls)}\n`, "utf8");
          return readFileSync(path);
        },
        3,
      ),
    { message: "Markdown changed while being read" },
  );
  assert.equal(calls, 3);
});

void test("readStableRetry does not retry unrelated read errors", (t) => {
  const plan = join(sandbox(t), "plan.md");
  writeFileSync(plan, "ok\n", "utf8");
  let calls = 0;
  assert.throws(
    () =>
      readStableRetry(plan, () => {
        calls++;
        throw new Error("boom");
      }),
    { message: "boom" },
  );
  assert.equal(calls, 1);
});
