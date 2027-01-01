import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../../../tooling/process-timeout.fixture.ts";
import { spawnExec } from "../../../core/entry.ts";
import { landCheckCmd } from "../entry-p9b.ts";
import { runPy } from "../node-compositor-fixture.test.ts";

const target = "github.com/org/demo#7";
function withLanding(run: (fx: ReturnType<typeof landingFixture>) => void, queue = false) {
  const dir = mkdtempSync(join(tmpdir(), "skipped-landing-"));
  try {
    run(landingFixture(dir, queue));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function landingFixture(dir: string, queue: boolean) {
  const repo = join(dir, "repo");
  mkdirSync(repo);
  const env = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: dir,
    AO_HOST_ID: "all-skipped-flow-test",
    GIT_CONFIG_NOSYSTEM: "1",
    AO_WAIT_CHECKS_BASE_SECONDS: "0.005",
  };
  const git = (...args: string[]) => {
    const result = spawnExec({
      file: "git",
      args,
      cwd: repo,
      timeoutMs: PROCESS_HANG_TIMEOUT_MS,
      input: new Uint8Array(),
      env: {
        ...env,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.com",
      },
    });
    assert.equal(result.kind, "exit");
    assert.equal(result.status, 0, new TextDecoder().decode(result.stderr));
    return new TextDecoder().decode(result.stdout).trim();
  };
  git("init", "-b", "main");
  git("remote", "add", "origin", "https://github.com/org/demo.git");
  writeFileSync(
    join(repo, "AGENTS.md"),
    "## Orchestration\n- Repo-name: demo\n" +
      (queue ? "- Merge-queue: on\n" : "- Land: squash merge\n"),
  );
  git("add", ".");
  git("commit", "-m", "base");
  const base = git("rev-parse", "HEAD");
  git("update-ref", "refs/remotes/origin/main", base);
  git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  git("checkout", "-b", "feature");
  git("commit", "--allow-empty", "-m", "head");
  const head = git("rev-parse", "HEAD");
  const [assets, ledger, adapter, receipt] = [
    "assets.yaml",
    "ledger.jsonl",
    "adapter",
    "receipt.json",
  ].map((name) => join(dir, name)) as [string, string, string, string];
  writeFileSync(assets, "preferences:\n  review:\n    cross_family_high_risk: false\n");
  writeFileSync(adapter, "#!/bin/sh\nexit 99\n", { mode: 0o755 });
  writeFileSync(
    ledger,
    JSON.stringify({
      event: "review-round",
      repo: "demo",
      ref: target,
      base,
      head,
      result: "clean",
      dirty: false,
      run_id: "review-7",
      evidence: ["diff-ok"],
      ts: "2026-12-25T10:00:00Z",
    }) + "\n",
  );
  const range = {
    repo: "github.com/org/demo",
    target,
    base,
    base_ref: "main",
    head,
    draft: false,
    merge_queue: queue,
  };
  const calls = join(dir, "calls");
  const land = (flags: string[], first = "SKIPPED") => {
    writeFileSync(
      adapter,
      `#!/usr/bin/env python3
import json, sys
op = json.load(sys.stdin)["operation"]
with open(${JSON.stringify(calls)}, "a+") as log:
    log.write(op + "\\n")
    log.seek(0)
    reads = log.read().splitlines().count("read")
state = json.loads('${JSON.stringify(range)}')
state["checks"] = [dict(name="Build", required=True, status="${first}" if reads <= 2 else "passed")]
print(json.dumps({"read": state, "status": {"status": "not admitted"},
    "merge": {"status": "merged", "sha": state["head"]}, "queue": {}}[op]))
`,
    );
    const args = [
      "--ref",
      target,
      "--target",
      target,
      "--repo-dir",
      repo,
      "--adapter",
      adapter,
      "--assets",
      assets,
      "--ledger",
      ledger,
      "--risk",
      "low",
      ...flags,
    ];
    const result = landCheckCmd(args, { cwd: repo, env });
    return { result, args };
  };
  return { assets, ledger, land, receipt, range, calls, repo, env };
}

for (const mode of ["merge", "queue", "wait-checks"]) {
  void test("executable adapter matches Python on skipped checks: " + mode, () => {
    withLanding(({ land, ledger, calls, repo, env }) => {
      const wait = mode === "wait-checks";
      const before = readFileSync(ledger);
      const { result, args } = land(
        ["--operation", "merge", ...(wait ? ["--wait-checks"] : [])],
        wait ? "NEUTRAL" : "SKIPPED",
      );
      const actual = readFileSync(calls, "utf8");
      writeFileSync(calls, "");
      const oracle = join(env.HOME, "oracle");
      mkdirSync(oracle);
      const path = join(oracle, "ledger.jsonl");
      writeFileSync(path, before);
      const expected = runPy(
        args.map((arg) => (arg === ledger ? path : arg)),
        repo,
        { ...env, HOME: oracle },
      );
      assert.equal(expected.exitCode, 0, JSON.stringify(expected));
      assert.deepEqual(result, { status: "handled", ...expected });
      assert.equal(actual, readFileSync(calls, "utf8"));
      assert.equal(actual.trim().split("\n").at(-1), mode === "queue" ? "queue" : "merge");
    }, mode === "queue");
  });
}

for (const kind of ["unreadable", "malformed"]) {
  void test(`queue status validates flags and holds with ${kind} assets`, () => {
    withLanding(({ land, assets, receipt, range }) => {
      if (kind === "unreadable") {
        rmSync(assets);
        mkdirSync(assets);
      } else writeFileSync(assets, "- invalid top-level assets\n");
      const badFlags = land(["--status"]).result;
      assert.equal(badFlags.status, "handled", JSON.stringify(badFlags));
      assert.equal(badFlags.exitCode, 3);
      assert.ok(
        badFlags.stdout.includes(
          "use --status --adapter ADAPTER --target ITEM --ref ITEM --risk LEVEL --receipt FILE alone",
        ),
      );

      writeFileSync(
        receipt,
        JSON.stringify({
          ...range,
          version: 1,
          risk: "low",
          queue: true,
          decision: "land",
          base_tip: range.base,
        }),
      );
      const badAssets = land(["--status", "--receipt", receipt]).result;
      assert.equal(badAssets.status, "handled", JSON.stringify(badAssets));
      assert.equal(badAssets.exitCode, 0);
      assert.ok(badAssets.stdout.includes("not admitted; the adapter reports no queue entry"));
    });
  });
}
