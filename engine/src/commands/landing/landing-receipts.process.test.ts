// Surviving uncovered assertions from tests/test_orch_landing_receipts.py run through the TS
// `landCheckCmd` entry point against real hermetic git repositories.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";

import { landCheckCmd } from "./entry-p9b.ts";
import { appendRow, git, makeAdapter, makeRepoFixture } from "./node-compositor-fixture.test.ts";

const ROOT = resolve(import.meta.dirname, "../../../..");
const CATALOG_SRC = join(ROOT, "tests/fixtures/behaviour/inputs/catalog.yaml");
const REPO = "github.com/team/example";
const REF = `${REPO}#7`;

function prepareForge(policy: string) {
  const fx = makeRepoFixture();
  const candidate = fx.head;
  git(fx.repo, ["checkout", "--quiet", "--detach", fx.base]);
  const policyPath = join(fx.repo, ".agents/orchestration.md");
  mkdirSync(join(fx.repo, ".agents"), { recursive: true });
  writeFileSync(policyPath, policy);
  git(fx.repo, ["add", policyPath]);
  git(fx.repo, ["commit", "--quiet", "-m", "base policy"]);
  const base = git(fx.repo, ["rev-parse", "HEAD"]);
  git(fx.repo, ["update-ref", "refs/remotes/origin/main", base]);
  git(fx.repo, ["cherry-pick", candidate]);
  const head = git(fx.repo, ["rev-parse", "HEAD"]);
  git(fx.repo, ["remote", "set-url", "origin", `git@github.com:team/example.git`]);
  const forgePath = join(fx.dir, "forge.json");
  writeFileSync(
    forgePath,
    JSON.stringify({ repo: REPO, target: REF, base, base_ref: "main", head }),
  );
  return { fx, base, head, forgePath };
}

void test("harness-scoped exception does not approve a receipt", () => {
  const { fx, base, head, forgePath } = prepareForge(
    '- Repo-name: example\n- Review-options: {"cross_family_high_risk": true, "allow_authorized_exception": true}\n',
  );
  try {
    const ledger = join(fx.dir, "state/ledger.jsonl");
    const receipt = join(fx.dir, "receipt.json");
    appendRow(ledger, {
      event: "review-round",
      repo: "example",
      ref: REF,
      base,
      head,
      result: "clean",
      dirty: false,
      run_id: "same",
      evidence: ["checks:green"],
      implementer: "engine-a",
      author_family: "family-a",
      reviewer: "pool-c:engine-z@high",
      family: "family-a",
      ts: "2026-12-25T10:01:00Z",
    });

    const grant = {
      repo: "example",
      ref: REF,
      base,
      head,
      approval: "https://example.invalid/approval/7",
    };
    writeFileSync(
      fx.assets,
      "version: 1\nharnesses:\n  h1:\n    preferences:\n      review:\n        authorized_exceptions:\n" +
        `          - ${JSON.stringify(grant)}\n`,
    );
    const res = landCheckCmd(
      [
        "--repo",
        fx.repo,
        "--ref",
        REF,
        "--target",
        REF,
        "--risk",
        "high",
        "--forge-state",
        forgePath,
        "--write-receipt",
        receipt,
        "--catalog",
        CATALOG_SRC,
        "--assets",
        fx.assets,
        "--ledger",
        ledger,
      ],
      { cwd: fx.dir, env: { ...fx.env, AGENT_ORCHESTRATION_HARNESS: "h1" } },
    );
    assert.deepEqual(res, { status: "defer", reason: "harness overlays" });
    assert.equal(existsSync(receipt), false);
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

void test("catalog change invalidates the receipt", () => {
  const { fx, base, head, forgePath } = prepareForge("- Repo-name: example\n");
  try {
    const ledger = join(fx.dir, "state/ledger.jsonl");
    const receipt = join(fx.dir, "receipt.json");
    appendRow(ledger, {
      event: "review-round",
      repo: "example",
      ref: REF,
      base,
      head,
      result: "clean",
      dirty: false,
      run_id: "cross",
      evidence: ["checks:green"],
      implementer: "engine-a",
      author_family: "family-a",
      reviewer: "pool-b:engine-b@high",
      family: "family-b",
      ts: "2026-12-25T10:01:00Z",
    });

    const adapter = makeAdapter(
      join(fx.dir, "adapter"),
      `if req["operation"] == "read":\n    print(open(${JSON.stringify(forgePath)}).read())`,
    );
    const catalogText = readFileSync(CATALOG_SRC, "utf8");
    assert.ok(catalogText.includes("scores: {high: 64}"));
    const catalog = join(fx.dir, "catalog.yaml");
    writeFileSync(catalog, catalogText);

    const baseArgs = [
      "--repo",
      fx.repo,
      "--ref",
      REF,
      "--target",
      REF,
      "--risk",
      "low",
      "--adapter",
      adapter,
      "--catalog",
      catalog,
      "--assets",
      fx.assets,
      "--ledger",
      ledger,
    ];
    const written = landCheckCmd([...baseArgs, "--write-receipt", receipt], {
      cwd: fx.dir,
      env: fx.env,
    });
    assert.equal(written.status, "handled", JSON.stringify(written));
    assert.equal(written.exitCode, 0, written.stdout + written.stderr);

    writeFileSync(catalog, catalogText.replace("scores: {high: 64}", "scores: {high: 63}"));
    const queued = landCheckCmd([...baseArgs, "--receipt", receipt, "--operation", "queue"], {
      cwd: fx.dir,
      env: fx.env,
    });
    assert.equal(queued.status, "handled", JSON.stringify(queued));
    assert.equal(queued.exitCode, 3, queued.stdout + queued.stderr);
    assert.ok(
      queued.stdout.includes("receipt does not match current policy or evidence"),
      queued.stdout,
    );
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});
