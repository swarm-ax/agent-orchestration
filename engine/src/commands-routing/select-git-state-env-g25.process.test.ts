import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { test, type TestContext } from "node:test";

import { parseYaml } from "../core/yaml.ts";
import { buildDiscoveryCache, discoveryCachePath, writeDiscoveryCache } from "../host/discovery.ts";
import { runSelect } from "./select.ts";

const PLAIN_ASSETS = `version: 1
providers:
  - id: claude
    status: ok
  - id: codex
    status: ok
`;

function sandbox(t: TestContext) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), "ao-j2d-g25-")));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const baseEnv: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    HOME: home,
    XDG_STATE_HOME: join(home, "state"),
    XDG_CONFIG_HOME: join(home, "config"),
    XDG_CACHE_HOME: join(home, "cache"),
    GIT_CONFIG_NOSYSTEM: "1",
  };
  const repo = join(home, "demo-repo");
  const init = spawnSync("git", ["init", "-q", "-b", "main", repo], {
    env: baseEnv,
    encoding: "utf8",
  });
  assert.equal(init.status, 0, init.stderr);
  const remote = spawnSync(
    "git",
    ["remote", "add", "origin", "https://github.com/example/demo-repo.git"],
    { cwd: repo, env: baseEnv, encoding: "utf8" },
  );
  assert.equal(remote.status, 0, remote.stderr);
  const assetsPath = join(home, "assets.yaml");
  writeFileSync(assetsPath, PLAIN_ASSETS, "utf8");
  mkdirSync(join(home, "plans"), { recursive: true });
  return { home, baseEnv, repo, assetsPath };
}

void test("G25(b) and G25(c): select C6 holds with benign GIT_* vars and defers cleanly on dropped GIT_COMMON_DIR", (t) => {
  const { home, baseEnv, repo, assetsPath } = sandbox(t);
  const envWithT3 = {
    ...baseEnv,
    AGENT_ORCHESTRATION_ASSETS: assetsPath,
    T3CODE_THREAD_ID: "t3-thread-1",
  };
  const assetsMap = parseYaml(PLAIN_ASSETS);
  assert.ok(assetsMap instanceof Map);
  const cachePath = discoveryCachePath({ harness: "t3", env: envWithT3 });
  const cache = buildDiscoveryCache({
    harness: "t3",
    source: "file",
    assets: assetsMap,
    providers: [
      { id: "claude", can_run_child: true, models: ["claude-opus-5-5"] },
      { id: "codex", can_run_child: true, models: ["gpt-6-2-sol"] },
    ],
  });
  writeDiscoveryCache(cachePath, cache);

  const ledger = join(home, "ledger.jsonl");
  const argv = [
    "--role",
    "reviewer",
    "--complexity",
    "standard",
    "--risk",
    "medium",
    "--implementer",
    "claude:claude-opus-5-5",
    "--available",
    "claude:claude-opus-5-5",
    "--ref",
    "item-c6",
  ];

  // G25(b): benign GIT_* vars -> C6 holds (exit 1, 0 rows written)
  const held = runSelect(argv, {
    cwd: repo,
    repoRoot: repo,
    assetsPath,
    env: {
      ...envWithT3,
      GIT_OPTIONAL_LOCKS: "0",
      GIT_AUTHOR_NAME: "a",
      GIT_PS1_SHOWDIRTYSTATE: "1",
    },
  });
  assert.equal(held.kind, "handled", `expected C6 hold, got ${JSON.stringify(held)}`);
  assert.equal(held.exitCode, 1);
  assert.equal(existsSync(ledger), false, "C6 hold must write 0 rows to ledger");

  // G25(c): dropped git state var (GIT_COMMON_DIR) -> defers cleanly to Python (no false C6 hold, nothing written)
  const deferred = runSelect(argv, {
    cwd: repo,
    repoRoot: repo,
    assetsPath,
    env: {
      ...envWithT3,
      GIT_COMMON_DIR: join(home, "other-common"),
    },
  });
  assert.equal(
    deferred.kind,
    "defer",
    `expected clean defer on GIT_COMMON_DIR, got ${JSON.stringify(deferred)}`,
  );
  assert.equal(existsSync(ledger), false, "defer must write 0 rows to ledger");
});
