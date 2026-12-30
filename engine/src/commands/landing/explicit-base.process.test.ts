// Surviving uncovered assertions from tests/test_landing_explicit_base.py run through the TS
// `landCheckCmd` entry point against real hermetic git repositories.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";

import { landCheckCmd } from "./entry-p9b.ts";
import { appendRow, cleanRow, git, makeRepoFixture } from "./node-compositor-fixture.test.ts";

const ROOT = resolve(import.meta.dirname, "../../../..");
const CATALOG = join(ROOT, "tests/fixtures/behaviour/inputs/catalog.yaml");
const CLI = join(ROOT, "engine/src/cli.ts");
const POLICY = "## Orchestration\n- Repo-name: example\n- Land: squash merge\n";

function advance(repo: string, file: string, message: string): string {
  writeFileSync(join(repo, file), `${message}\n`);
  git(repo, ["add", file]);
  git(repo, ["commit", "-qm", message]);
  return git(repo, ["rev-parse", "HEAD"]);
}

function land(
  fx: ReturnType<typeof makeRepoFixture>,
  ledger: string,
  ref: string,
  base: string,
  head: string,
  extra: readonly string[] = [],
) {
  return landCheckCmd(
    [
      "--ref",
      ref,
      "--risk",
      "low",
      "--repo",
      fx.repo,
      "--base",
      base,
      "--head",
      head,
      "--catalog",
      CATALOG,
      "--assets",
      fx.assets,
      "--ledger",
      ledger,
      ...extra,
    ],
    { cwd: fx.repo, env: fx.env },
  );
}

void test("explicit base ahead holds until the target is fetched", () => {
  const fx = makeRepoFixture(POLICY);
  try {
    const ledger = join(fx.dir, "state/ledger.jsonl");
    const base = fx.head;
    const current = advance(fx.repo, "index.txt", "Follow-up");
    appendRow(ledger, { ...cleanRow("EX-7", base, current, "follow-up"), repo: "example" });

    const held = land(fx, ledger, "EX-7", base, current);
    assert.equal(held.status, "handled", JSON.stringify(held));
    assert.equal(held.exitCode, 3);
    assert.ok(held.stdout.includes("ancestor of the fetched tip"), held.stdout);
    const retry = held.stdout.split(", then run ").at(-1)?.trim();
    const mergeBase = `git -C ${fx.repo} merge-base origin/main ${current}`;
    assert.equal(
      retry,
      `orch.py land-check --ref EX-7 --risk low --repo ${fx.repo} --head ${current} --ledger ${ledger} --assets ${fx.assets} --catalog ${CATALOG} --base "$(${mergeBase})"`,
    );

    git(fx.repo, ["update-ref", "refs/remotes/origin/main", base]);
    const passed = land(fx, ledger, "EX-7", base, current);
    assert.equal(passed.status, "handled", JSON.stringify(passed));
    assert.equal(passed.exitCode, 0, passed.stdout + passed.stderr);
    assert.ok(passed.stdout.includes("action: land now"), passed.stdout);
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

void test("printed fetch and retry reach full review with unchanged tip", () => {
  const fx = makeRepoFixture(POLICY);
  try {
    const ledger = join(fx.dir, "state/ledger.jsonl");
    const tip = fx.base;
    const parent = fx.head;
    appendRow(ledger, {
      ...cleanRow("EX-7", tip, parent, "r1"),
      repo: "example",
      result: "findings",
      finding_class: "regression-vs-base",
    });
    const current = advance(fx.repo, "index.txt", "Follow-up");
    appendRow(ledger, {
      ...cleanRow("EX-7", parent, current, "follow-up"),
      repo: "example",
      finding_class: "follow-up",
    });

    const upstream = join(fx.dir, "upstream.git");
    mkdirSync(upstream);
    git(upstream, ["init", "-q", "--bare"]);
    git(fx.repo, ["push", "-q", upstream, `${tip}:refs/heads/main`]);
    git(fx.repo, ["remote", "set-url", "origin", upstream]);

    for (const [mode, expectedHoldRc] of [
      [[], 3],
      [["--plan"], 1],
    ] as const) {
      const held = land(fx, ledger, "EX-7", parent, current, mode);
      assert.equal(held.status, "handled", JSON.stringify(held));
      assert.equal(held.exitCode, expectedHoldRc, held.stdout + held.stderr);
      const tail = held.stdout.trim().split("; run ").at(-1) ?? "";
      const [fetchCmd, retryRaw] = tail.split(", then run ");
      assert.equal(fetchCmd, `git -C ${fx.repo} fetch origin main`);
      const fetchRes = spawnSync("sh", ["-c", fetchCmd], {
        cwd: fx.dir,
        env: fx.env,
        encoding: "utf8",
      });
      assert.equal(fetchRes.status, 0, fetchRes.stderr);
      assert.equal(git(fx.repo, ["rev-parse", "refs/remotes/origin/main"]), tip);

      assert.ok(retryRaw !== undefined);
      const [retryPrefix, mergeBasePart] = retryRaw.split(' --base "$(');
      assert.ok(mergeBasePart !== undefined, retryRaw);
      const mergeBaseCmd = mergeBasePart.slice(0, -2);
      const mbRes = spawnSync("sh", ["-c", mergeBaseCmd], {
        cwd: fx.dir,
        env: fx.env,
        encoding: "utf8",
      });
      assert.equal(mbRes.status, 0, mbRes.stderr);
      const mergeBase = mbRes.stdout.trim();
      assert.equal(mergeBase, tip);

      const args = (retryPrefix ?? "").trim().split(" ").filter(Boolean);
      assert.equal(args.filter((a) => a === "--plan").length, mode.length);
      assert.ok(!args.includes("--base"), retryPrefix);
      const replayArgs = [...args.slice(2), "--base", mergeBase];
      const replay = landCheckCmd(replayArgs, { cwd: fx.dir, env: fx.env });
      if (mode.length > 0) {
        const python = spawnSync(process.execPath, [CLI, "land-check", ...replayArgs], {
          cwd: fx.dir,
          env: { ...fx.env, AO_ENGINE: "python" },
          encoding: "utf8",
        });
        assert.deepEqual(replay, {
          status: "handled",
          exitCode: python.status,
          stdout: python.stdout,
          stderr: python.stderr,
        });
        assert.equal(python.status, 0, python.stdout + python.stderr);
        assert.ok(python.stdout.startsWith("review evidence: stale"), python.stdout);
        assert.ok(python.stdout.includes("follow the numbered review plan"), python.stdout);
        continue;
      }
      assert.equal(replay.status, "handled", JSON.stringify(replay));
      assert.equal(replay.exitCode, 3, replay.stdout + replay.stderr);
      assert.ok(replay.stdout.includes("orch.py review-round"), replay.stdout);
      assert.ok(replay.stdout.includes(`--base ${tip} --head ${current}`), replay.stdout);
      assert.ok(!replay.stdout.includes("action: land now"), replay.stdout);
    }
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

void test("divergent explicit base holds even with an exact review", () => {
  const fx = makeRepoFixture(POLICY);
  try {
    const ledger = join(fx.dir, "state/ledger.jsonl");
    git(fx.repo, ["checkout", "-q", "--detach", fx.base]);
    git(fx.repo, ["commit", "--allow-empty", "-qm", "Divergent target"]);
    git(fx.repo, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
    git(fx.repo, ["checkout", "-q", "--detach", fx.head]);

    const base = fx.head;
    const current = advance(fx.repo, "index.txt", "Follow-up");
    appendRow(ledger, { ...cleanRow("EX-7", base, current, "review"), repo: "example" });

    const held = land(fx, ledger, "EX-7", base, current);
    assert.equal(held.status, "handled", JSON.stringify(held));
    assert.equal(held.exitCode, 3);
    assert.ok(held.stdout.includes("ancestor of the fetched tip"), held.stdout);
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});
