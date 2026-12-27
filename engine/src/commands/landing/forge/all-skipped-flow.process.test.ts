import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { spawnExec } from "../../../core/entry.ts";
import { landCheckCmd } from "../node-compositor.ts";
import { ok } from "./landing-rows.test.ts";

const target = "github.com/org/demo#7";
function withLanding(run: (fx: ReturnType<typeof landingFixture>) => void) {
  const dir = mkdtempSync(join(tmpdir(), "skipped-landing-"));
  try {
    run(landingFixture(dir));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function landingFixture(dir: string) {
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
      timeoutMs: 10_000,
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
    "## Orchestration\n- Repo-name: demo\n- Land: squash merge\n",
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
    merge_queue: false,
  };
  const land = (flags: string[], status: (read: number) => string = () => "SKIPPED") => {
    let reads = 0;
    let merges = 0;
    const result = landCheckCmd(
      [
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
      ],
      {
        cwd: repo,
        env,
        exec: (req) => {
          if (req.file !== adapter) return spawnExec(req);
          const { operation } = JSON.parse(new TextDecoder().decode(req.input)) as {
            operation: string;
          };
          if (operation === "read")
            return ok({
              ...range,
              checks: [{ name: "Build", required: true, status: status(++reads) }],
            });
          if (operation === "status") return ok({ status: "not admitted" });
          assert.equal(operation, "merge");
          merges++;
          return ok({ status: "merged", sha: head });
        },
      },
    );
    return { result, reads, merges };
  };
  return { assets, ledger, land, receipt, range };
}

void test("executable adapter preflight records skipped required checks as pending", () => {
  withLanding(({ land, ledger }) => {
    const { result, merges } = land(["--operation", "merge"]);
    assert.equal(merges, 0);
    assert.equal(result.status, "handled", JSON.stringify(result));
    assert.equal(result.exitCode, 3);
    assert.ok(result.stdout.includes("required checks are unverified"));
    assert.ok(!result.stdout.includes("; retry with "));
    assert.ok(!result.stdout.includes("--plan"));
    assert.ok(
      result.stdout
        .split("\n")
        .some((line) => line.includes("action: ") && line.includes("--operation merge")),
    );
    assert.ok(
      readFileSync(ledger, "utf8")
        .trimEnd()
        .split("\n")
        .some((line) => (JSON.parse(line) as { reason?: string }).reason === "checks-pending"),
    );
  });
});

void test("one-call wait-checks retries the executable adapter when all checks start skipped", () => {
  withLanding(({ land }) => {
    const { result, reads, merges } = land(["--operation", "merge", "--wait-checks"], (read) =>
      read <= 2 ? "NEUTRAL" : "passed",
    );
    assert.equal(result.status, "handled", JSON.stringify(result));
    assert.equal(result.exitCode, 0, result.stdout);
    assert.equal(merges, 1);
    assert.ok(reads >= 3);
  });
});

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
