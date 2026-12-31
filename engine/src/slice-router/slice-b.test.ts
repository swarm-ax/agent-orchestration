import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";

import { readRecords, recordCall } from "./record.ts";
import { PORTED_COMMANDS, type RouteContext } from "./router.ts";
import { due } from "./shadow.ts";
import { dispatchSliceBNative, isSliceBNative } from "./slice-b-native.ts";
import { SLICE_B_COMMANDS, dispatchSliceB, isSliceB, type SliceBContext } from "./slice-b.ts";

const box = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "ao-slice-b-unit-"));
after(() => rmSync(box, { recursive: true, force: true }));

function makeRepo(): { dir: string; base: string } {
  const dir = join(box, "repo");
  mkdirSync(dir, { recursive: true });
  const env = {
    PATH: process.env.PATH ?? "",
    HOME: box,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.invalid",
    GIT_AUTHOR_DATE: "2026-12-01T00:00:00Z",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.invalid",
    GIT_COMMITTER_DATE: "2026-12-01T00:00:00Z",
  };
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: dir, env, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main", "--template=");
  writeFileSync(join(dir, "a.txt"), "hello\n");
  git("add", "-A");
  git("commit", "-qm", "base");
  return { dir, base: git("rev-parse", "HEAD") };
}

const repo = makeRepo();

function ctx(route: Partial<RouteContext> = {}, more: Partial<SliceBContext> = {}): SliceBContext {
  return {
    cwd: repo.dir,
    home: box,
    route: {
      assets: { preferences: { runtime: { engine: "ts" } } },
      env: { PATH: process.env.PATH ?? "", HOME: box },
      nativeAvailable: true,
      nodeAvailable: true,
      ...route,
    },
    ...more,
  };
}

void test("SLICE_B_COMMANDS contains scope and review-round and PORTED_COMMANDS includes both", () => {
  assert.deepEqual([...SLICE_B_COMMANDS], ["scope", "review-round"]);
  assert.equal(isSliceB("scope"), true);
  assert.equal(isSliceB("review-round"), true);
  assert.equal(isSliceB("select"), false);
  assert.equal(isSliceB("history"), false);
  assert.ok(PORTED_COMMANDS.includes("scope"));
  assert.ok(PORTED_COMMANDS.includes("review-round"));
  assert.equal(isSliceBNative("scope"), true);
  assert.equal(isSliceBNative("review-round"), true);
  assert.equal(isSliceBNative("select"), false);
  assert.equal(dispatchSliceBNative("review-round", ["--help"], ctx()).status, "handled");
  assert.deepEqual(dispatchSliceBNative("scope", ["--base", repo.base], ctx()), {
    status: "handled",
    exitCode: 0,
    stdout: "action: ok\n",
    stderr: "",
  });
});

void test("native review-round answers text inspection, delegates other forms, and respects runtime pins", () => {
  const command = "review-round";
  const native = ctx({ nodeAvailable: false });
  const forms = [
    ["--ref", "PR-1", "--text-only"],
    ["--text-only", "--ref", "PR-1"],
    ["--ref=PR-1", "--text-only"],
  ];
  for (const argv of forms) {
    assert.equal(isSliceBNative(command, argv), true);
    assert.deepEqual(dispatchSliceBNative(command, argv, native), {
      status: "handled",
      exitCode: 0,
      stdout: "action: diff-check the text and record the result in the PR\n",
      stderr: "",
    });
  }
  const malformed = ["--ref", "--text-only", "PR-1"];
  assert.equal(isSliceBNative(command, malformed), true);
  assert.deepEqual(dispatchSliceBNative(command, malformed, native), {
    status: "handled",
    exitCode: 2,
    stdout: "",
    stderr:
      "usage: orch.py review-round [options] [--assets FILE]\n" +
      "orch.py review-round: error: argument --ref: expected one argument\n",
  });
  for (const argv of [
    ["--ref", "PR-1", "--text-only", "--head", repo.base],
    ["--ref", "PR-1", "--text-only", "--selection", "selection-1"],
    ["--ref", "PR-1", "--text-only", "--run-id", "review-1"],
  ]) {
    assert.equal(isSliceBNative(command, argv), true);
    assert.equal(dispatchSliceBNative(command, argv, native).status, "defer");
  }
  for (const pin of ["python", "node"]) {
    const pinned = ctx({
      assets: {
        preferences: { runtime: { engine: "ts", slice_overrides: { [command]: pin } } },
      },
    });
    assert.deepEqual(dispatchSliceBNative(command, forms[0] ?? [], pinned), {
      status: "defer",
      reason: "explicit override",
    });
  }
  assert.equal(
    dispatchSliceBNative(command, forms[0] ?? [], ctx({}, { cwd: join(box, "missing") })).status,
    "defer",
  );
});

void test("dispatcher respects router engine, overrides, and command membership", () => {
  assert.deepEqual(dispatchSliceB("scope", ["--base", repo.base], ctx({ assets: {} })), {
    status: "defer",
    reason: "runtime engine python",
  });
  assert.deepEqual(
    dispatchSliceB(
      "scope",
      ["--base", repo.base],
      ctx({
        assets: {
          preferences: { runtime: { engine: "ts", slice_overrides: { scope: "python" } } },
        },
      }),
    ),
    { status: "defer", reason: "explicit override" },
  );
  assert.deepEqual(dispatchSliceB("select", [], ctx()), {
    status: "defer",
    reason: "not a Slice B command",
  });
});

void test("dispatcher runs scope, preserves silent defers, and catches thrown errors", () => {
  const ok = dispatchSliceB("scope", ["--base", repo.base], ctx());
  assert.deepEqual(ok, { status: "handled", exitCode: 0, stdout: "action: ok\n", stderr: "" });

  const incomplete = dispatchSliceB(
    "scope",
    ["--base", repo.base, "--task", "implementation"],
    ctx(),
  );
  assert.deepEqual(incomplete, {
    status: "handled",
    exitCode: 1,
    stdout: "action: pass --role and --risk with --task\n",
    stderr: "",
  });

  const execThrows = dispatchSliceB(
    "scope",
    ["--base", repo.base],
    ctx(
      {},
      {
        exec: () => {
          throw new Error("boom");
        },
      },
    ),
  );
  assert.deepEqual(execThrows, { status: "defer", reason: "scope diff needs Python" });

  const badCtx = ctx();
  Object.defineProperty(badCtx, "home", {
    get: () => {
      throw new Error("boom");
    },
  });
  const boom = dispatchSliceB("scope", ["--base", repo.base], badCtx);
  assert.deepEqual(boom, { status: "defer", reason: "handler failed: boom" });
});

void test("record.ts REASONS buckets all fixed scope defer reasons", () => {
  const state = join(box, "state");
  const env = { HOME: box, XDG_STATE_HOME: state };
  const reasons = [
    "not a Slice B command",
    "scope --idempotency-key needs Python",
    "scope --task needs Python",
    "scope criss-cross history needs Python",
    "scope implementation receipt needs Python",
    "scope compatibility warning needs Python",
    "scope unsafe base needs Python",
    "scope invalid --expect glob needs Python",
    "scope diff needs Python",
  ];
  for (const reason of reasons) {
    recordCall(env, ["scope", "--base", "main"], Date.now(), { defer: reason });
  }
  const { records, skipped } = readRecords(env);
  assert.equal(skipped, 0);
  assert.deepEqual(
    records.map((row) => row.defer),
    reasons,
  );
});

void test("shadow FORMS accepts only read-only scope forms", () => {
  const env = { HOME: box, XDG_STATE_HOME: join(box, "shadow-state"), AO_ENGINE_SHADOW: "1" };
  const allowed = [
    ["scope", "--base", "main"],
    ["scope", "--base=main", "--full"],
    ["scope", "--base", "main", "--head", "a".repeat(40), "--max-files", "5", "--max-lines", "100"],
    ["scope", "--base", "main", "--expect", "src/**", "docs/", "--repo", repo.dir],
    ["scope", "--base", "main", "--repo-dir", repo.dir],
  ];
  const rejected = [
    ["scope", "--base", "main", "--author", "claude:claude-opus-5-5"],
    ["scope", "--base", "main", "--author-role", "implementer"],
    ["scope", "--base", "main", "--ref", "item-7"],
    ["scope", "--base", "main", "--task", "implementation"],
    ["scope", "--base", "main", "--au=claude:claude-opus-5-5"],
    ["scope", "--base", "main", "--re=item-7"],
    ["scope", "--base", "main", "--ledger", "ledger.jsonl"],
    ["scope", "--base", "main", "--"],
    ["scope", "--base", "main", "-h"],
    ["scope", "--base", "--author"],
  ];
  for (const argv of allowed) {
    assert.equal(
      due(env, argv, repo.dir, () => 0),
      "compare",
      argv.join(" "),
    );
  }
  for (const argv of rejected) {
    assert.equal(
      due(env, argv, repo.dir, () => 0),
      undefined,
      argv.join(" "),
    );
  }
});

for (const dispatch of [dispatchSliceB, dispatchSliceBNative]) {
  void test(`${dispatch.name} defers an unavailable route before executing scope`, () => {
    const blocked = ctx(
      { env: { HOME: box, AO_ENGINE: "python" }, allowPython: false },
      { exec: () => assert.fail("scope tried to execute git") },
    );
    assert.deepEqual(dispatch("scope", ["--base", repo.base], blocked), {
      status: "defer",
      reason: "Python is unavailable in this release",
    });
    assert.equal(dispatch("scope", ["--base", repo.base], ctx()).status, "handled");
  });
}
