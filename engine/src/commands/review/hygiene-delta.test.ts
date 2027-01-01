// Autonomous unit & git-integration tests for `hygiene-delta.ts` and `nodeCapHooks.hygieneDelta`
// (D-L5-hygiene-carb, 0 python3 calls). Covers all 12 HygieneDeltaTests contracts from
// `tests/test_slice3b1_carb_hygiene.py`, including `test_policy_schema_validates_hygiene_paths`.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { after, test } from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../../tooling/process-timeout.fixture.ts";
import { scratchRoot } from "../../../tooling/scratch-root.ts";
import { spawnUtf8Exec } from "../../core/entry.ts";
import {
  DEFAULT_HYGIENE_PATHS,
  annotateRound,
  isHygieneDelta,
  reviewGit,
  validHygienePaths,
} from "./entry.ts";
import { nodeCapHooks } from "./node-cap-hooks.ts";

const TEMP = realpathSync(mkdtempSync(join(scratchRoot(), "ao-hygiene-delta-")));
after(() => rmSync(TEMP, { recursive: true, force: true }));

const BASE_ENV: Record<string, string> = {
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  LC_ALL: "C.UTF-8",
};
const COMMIT_ENV: Record<string, string> = {
  ...BASE_ENV,
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "t@example.com",
};

function makeRepo(name: string) {
  const root = join(TEMP, name);
  mkdirSync(root, { recursive: true });
  const runGit = (...args: string[]) => {
    const res = spawnSync("git", args, { cwd: root, env: COMMIT_ENV, encoding: "utf8" });
    assert.equal(res.status, 0, res.stderr);
    return res.stdout.trim();
  };
  runGit("init", "-b", "main");
  writeFileSync(join(root, "README.md"), "init\n");
  runGit("add", ".");
  runGit("commit", "-m", "init");
  const base = runGit("rev-parse", "HEAD");
  const git = reviewGit(spawnUtf8Exec, {
    cwd: root,
    env: BASE_ENV,
    keepEnv: Object.keys(BASE_ENV),
    timeoutMs: PROCESS_HANG_TIMEOUT_MS,
  });
  const commit = (relPath: string, content = "x\n") => {
    const target = join(root, relPath);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
    runGit("add", relPath);
    runGit("commit", "-m", `add ${relPath}`);
    return runGit("rev-parse", "HEAD");
  };
  return { root, base, git, runGit, commit };
}

void test("default hygiene_paths is empty and opt-in", () => {
  const repo = makeRepo("default-opt-in");
  const head = repo.commit("changes/foo.md", "bump: patch\n");
  assert.deepEqual(DEFAULT_HYGIENE_PATHS, []);
  assert.equal(isHygieneDelta(repo.git, repo.base, head, {}), false);
  const policy = { "Review-options": { hygiene_paths: ["changes/"] } };
  assert.equal(isHygieneDelta(repo.git, repo.base, head, policy), true);
});

void test("accepts custom hygiene_paths", () => {
  const repo = makeRepo("custom-paths");
  const head = repo.commit("docs/notes/changelog.txt", "note\n");
  const policy = { "Review-options": { hygiene_paths: ["docs/notes/"] } };
  assert.equal(isHygieneDelta(repo.git, repo.base, head, policy), true);
});

void test("rejects High risk path even when in hygiene_paths (string, parsed, and override)", () => {
  const repo = makeRepo("high-risk-wins");
  const head = repo.commit(".github/workflows/ci.yml", "name: ci\n");
  const policyStr = {
    "High risk": ".github/workflows/**; class:auto-activating",
    "Review-options": { hygiene_paths: [".github/workflows/", "changes/"] },
  };
  assert.equal(isHygieneDelta(repo.git, repo.base, head, policyStr), false);

  const policyParsed = {
    "High risk": [{ kind: "glob", value: ".github/workflows/**" }],
    "Review-options": { hygiene_paths: [".github/workflows/", "changes/"] },
  };
  assert.equal(isHygieneDelta(repo.git, repo.base, head, policyParsed), false);

  const policyOverride = { "Review-options": { hygiene_paths: [".github/workflows/"] } };
  assert.equal(
    isHygieneDelta(repo.git, repo.base, head, policyOverride, {
      highRiskPatterns: [".github/workflows/**"],
    }),
    false,
  );
});

void test("rejects empty diff", () => {
  const repo = makeRepo("empty-diff");
  assert.equal(isHygieneDelta(repo.git, repo.base, repo.base, {}), false);
  assert.equal(
    isHygieneDelta(repo.git, repo.base, repo.base, {
      "Review-options": { hygiene_paths: ["**"] },
    }),
    false,
  );
});

void test("rejects mixed hygiene and production files", () => {
  const repo = makeRepo("mixed-files");
  repo.commit("changes/foo.md", "bump: patch\n");
  const head = repo.commit("src/app.py", "print('hi')\n");
  const policy = { "Review-options": { hygiene_paths: ["changes/"] } };
  assert.equal(isHygieneDelta(repo.git, repo.base, head, policy), false);
});

void test("remains active when degraded environment flags are set", () => {
  const repo = makeRepo("degraded-env");
  const head = repo.commit("changes/foo.md", "bump: patch\n");
  const policy = { "Review-options": { hygiene_paths: ["changes/"] } };
  for (const extra of [{ AO_NO_DAEMON: "1" }, { AO_ENGINE: "python" }]) {
    const env = { ...BASE_ENV, ...extra };
    const git = reviewGit(spawnUtf8Exec, {
      cwd: repo.root,
      env,
      keepEnv: Object.keys(env),
      timeoutMs: PROCESS_HANG_TIMEOUT_MS,
    });
    assert.equal(isHygieneDelta(git, repo.base, head, policy), true);
  }
});

void test("rejects source: High risk directive even when in hygiene_paths", () => {
  const repo = makeRepo("source-directive");
  const head = repo.commit("changes/foo.md", "bump: patch\n");
  for (const highRisk of ["source:changes/foo.md", [{ kind: "source", value: "changes/foo.md" }]]) {
    const policy = { "High risk": highRisk, "Review-options": { hygiene_paths: ["changes/"] } };
    assert.equal(isHygieneDelta(repo.git, repo.base, head, policy), false);
  }
});

void test("rejects unsafe git refs", () => {
  const repo = makeRepo("unsafe-refs");
  const head = repo.commit("changes/foo.md", "bump: patch\n");
  const policy = { "Review-options": { hygiene_paths: ["changes/"] } };
  for (const bad of ["--option", `${repo.base}..${head}`, "bad ref", "bad\nref", "bad\x00ref"]) {
    assert.equal(isHygieneDelta(repo.git, bad, head, policy), false, `base=${bad}`);
    assert.equal(isHygieneDelta(repo.git, repo.base, bad, policy), false, `head=${bad}`);
  }
});

void test("policy schema validates hygiene_paths (validHygienePaths)", () => {
  assert.equal(validHygienePaths(["changes/", "docs/notes/**"]), true);
  assert.equal(validHygienePaths([]), true);
  assert.equal(validHygienePaths("changes/"), false);
  assert.equal(validHygienePaths(["./changes/"]), false);
  assert.equal(validHygienePaths(["source:changes/foo.md"]), false);
  assert.equal(validHygienePaths(["../outside"]), false);
  assert.equal(validHygienePaths(["class:auto-activating"]), false);
  assert.equal(validHygienePaths(["!changes/"]), false);
  assert.equal(validHygienePaths(["changes\\foo.md"]), false);
  assert.equal(validHygienePaths(["changes/[!a].md"]), false);
  assert.equal(validHygienePaths(["changes/[z-a].md"]), false);
  assert.equal(validHygienePaths(["changes/a b.md"]), false);
  assert.equal(validHygienePaths(["/abs/path"]), false);
  assert.equal(validHygienePaths(["changes/{a,b}.md"]), false);
});

void test("rejects rename from High risk path into hygiene_paths", () => {
  const repo = makeRepo("rename-high-risk");
  const base = repo.commit(".github/workflows/ci.yml", "name: ci\n");
  mkdirSync(join(repo.root, "changes"), { recursive: true });
  repo.runGit("mv", ".github/workflows/ci.yml", "changes/ci.yml");
  repo.runGit("commit", "-m", "rename ci");
  const head = repo.runGit("rev-parse", "HEAD");
  const policy = {
    "High risk": ".github/workflows/**",
    "Review-options": { hygiene_paths: ["changes/"] },
  };
  assert.equal(isHygieneDelta(repo.git, base, head, policy), false);
});

void test("handles non-ASCII paths without git quoting", () => {
  const repo = makeRepo("non-ascii");
  const head = repo.commit("changes/á.yml", "x: 1\n");
  const policy = {
    "High risk": "changes/*.yml",
    "Review-options": { hygiene_paths: ["**"] },
  };
  assert.equal(isHygieneDelta(repo.git, repo.base, head, policy), false);
  assert.equal(
    isHygieneDelta(repo.git, repo.base, head, {
      "Review-options": { hygiene_paths: ["changes/"] },
    }),
    true,
  );
});

void test("string High risk enforces class:auto-activating and honors auto_activating_exclude", () => {
  const repo = makeRepo("class-auto-activating");
  const head = repo.commit(".github/workflows/ci.yml", "name: ci\n");
  const policy = {
    "High risk": "class:auto-activating",
    "Review-options": { hygiene_paths: [".github/workflows/"] },
  };
  assert.equal(isHygieneDelta(repo.git, repo.base, head, policy), false);
  const excluded = {
    "High risk": "class:auto-activating",
    "Review-options": {
      hygiene_paths: [".github/workflows/"],
      auto_activating_exclude: [".github/workflows/**"],
    },
  };
  assert.equal(isHygieneDelta(repo.git, repo.base, head, excluded), true);
});

void test("rejects submodule gitlink when High risk reaches its subtree", () => {
  const repo = makeRepo("gitlink-subtree");
  repo.runGit("update-index", "--add", "--cacheinfo", `160000,${repo.base},sub`);
  repo.runGit("commit", "-m", "add gitlink");
  const head = repo.runGit("rev-parse", "HEAD");
  const highRiskSub = {
    "High risk": "sub/secret.txt",
    "Review-options": { hygiene_paths: ["**"] },
  };
  assert.equal(isHygieneDelta(repo.git, repo.base, head, highRiskSub), false);
  const safeSub = {
    "High risk": "other/**",
    "Review-options": { hygiene_paths: ["sub"] },
  };
  assert.equal(isHygieneDelta(repo.git, repo.base, head, safeSub), true);
});

void test("preserves CR in filenames without universal-newline normalization", () => {
  const repo = makeRepo("cr-filename");
  const head = repo.commit("changes/a\rb.md", "x\n");
  const matched = {
    "High risk": "changes/a\rb.md",
    "Review-options": { hygiene_paths: ["changes/"] },
  };
  assert.equal(isHygieneDelta(repo.git, repo.base, head, matched), false);
  const different = {
    "High risk": "changes/a\nb.md",
    "Review-options": { hygiene_paths: ["changes/"] },
  };
  assert.equal(isHygieneDelta(repo.git, repo.base, head, different), true);
});

void test("nodeCapHooks.hygieneDelta and annotateRound enforce High risk without deferring", () => {
  const repo = makeRepo("node-cap-hooks-wiring");
  const head = repo.commit("changes/note.md", "bump: patch\n");
  const targetPolicy = { "Review-options": { hygiene_paths: ["changes/"] } };
  const makeHooks = (policy?: Record<string, unknown>) =>
    nodeCapHooks(
      { base: repo.base, head },
      repo.root,
      "demo",
      {
        path: join(repo.root, "ledger.jsonl"),
        record: { ref: "PR-1", base: repo.base, head, dirty: false },
        now: "2026-12-25T10:00:00+00:00",
        selfLimit: 2,
        aliases: new Map(),
        options: { max_rounds: 3 },
        adjudicate: false,
        coordinates: { base: repo.base, head },
        ...(policy === undefined ? {} : { target: { policy, reviewable: true } }),
      },
      BASE_ENV,
      () => "",
    );

  const hooks = makeHooks(targetPolicy);
  assert.equal(hooks.hygieneDelta(repo.base, head), true);
  assert.deepEqual(
    annotateRound(
      { base: repo.base, head, dirty: true },
      [],
      targetPolicy,
      true,
      hooks.hygieneDelta,
    ),
    {},
  );
  assert.deepEqual(
    annotateRound(
      { base: repo.base, head, dirty: false },
      [],
      targetPolicy,
      true,
      hooks.hygieneDelta,
    ),
    { hygiene_delta: true, charge_v1: 0 },
  );

  // High risk in target policy blocks hygiene classification through nodeCapHooks.
  const highRiskHooks = makeHooks({
    "High risk": "changes/note.md",
    "Review-options": { hygiene_paths: ["changes/"] },
  });
  assert.equal(highRiskHooks.hygieneDelta(repo.base, head), false);

  // Checkout fallback roundPolicy() carries High risk from AGENTS.md.
  repo.commit(
    "AGENTS.md",
    "## Orchestration\n- Repo-name: demo\n- High risk: .github/workflows/**\n",
  );
  assert.equal(
    (makeHooks().roundPolicy() as Record<string, unknown>)["High risk"],
    ".github/workflows/**",
  );
});
