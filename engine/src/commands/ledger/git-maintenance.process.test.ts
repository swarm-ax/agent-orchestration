import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { checkout, git, GIT_ENV, type Box } from "./harness.process.test.ts";

void test("the harness git leaves no maintenance process or lock behind a commit", () => {
  const base = mkdtempSync(join(tmpdir(), "ledger-git-"));
  try {
    const work = join(base, "work");
    mkdirSync(work);
    const box: Box = { base, home: join(base, "home"), work, assets: join(base, "assets.yaml") };
    checkout(box);
    const trace = join(base, "trace.json");
    // Through the harness helper itself, so a change to what `git()` passes is what fails here.
    GIT_ENV.GIT_TRACE2_EVENT = trace;
    try {
      git(box, "commit", "-q", "--allow-empty", "-m", "two");
    } finally {
      delete GIT_ENV.GIT_TRACE2_EVENT;
    }
    const events = readFileSync(trace, "utf8");
    assert.ok(events.includes('"event":"start"'), "the trace recorded the commit");
    assert.ok(!events.includes("maintenance"), "no `git maintenance` child was started");
    for (const lock of ["maintenance.lock", "objects/maintenance.lock"]) {
      assert.equal(existsSync(join(work, ".git", lock)), false, lock);
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
