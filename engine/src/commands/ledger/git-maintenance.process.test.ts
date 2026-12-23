import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { checkout, GIT_ENV, type Box } from "./harness.process.test.ts";

void test("the harness git leaves no maintenance process or lock behind a commit", () => {
  const base = mkdtempSync(join(tmpdir(), "ledger-git-"));
  try {
    const work = join(base, "work");
    mkdirSync(work);
    const box: Box = { base, home: join(base, "home"), work, assets: join(base, "assets.yaml") };
    checkout(box);
    const trace = join(base, "trace.json");
    execFileSync("git", ["commit", "-q", "--allow-empty", "-m", "two"], {
      cwd: work,
      stdio: "ignore",
      env: { ...GIT_ENV, GIT_TRACE2_EVENT: trace },
    });
    const events = readFileSync(trace, "utf8");
    assert.ok(events.includes('"event":"start"'), "the trace recorded the commit");
    assert.ok(!events.includes("maintenance"), "no `git maintenance` child was started");
    assert.equal(existsSync(join(work, ".git", "maintenance.lock")), false);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
