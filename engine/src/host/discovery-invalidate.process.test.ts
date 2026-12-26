import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { runExhaust } from "../commands/assets/exhaust.ts";
import { runFailureCommand } from "../commands/assets/failure.ts";
import { runDiscover } from "../commands/ops/discover.ts";
import { readDiscoveryCache } from "./discovery.ts";

function sandbox(t: { after: (fn: () => void) => void }) {
  const cwd = mkdtempSync(join(tmpdir(), "ao-discovery-capture-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const cache = join(cwd, "discovery.json");
  const assets = join(cwd, "assets.yaml");
  return {
    cwd,
    cache,
    assets,
    env: {
      HOME: cwd,
      XDG_CONFIG_HOME: cwd,
      XDG_STATE_HOME: cwd,
      PATH: cwd + ":/bin:/usr/bin",
      AO_ENGINE: "ts",
      AO_DISCOVERY_FILE: cache,
      AGENT_ORCHESTRATION_ASSETS: assets,
    },
  };
}

void test("native failure and exhaust invalidate discovery only on provider/model availability errors", (t) => {
  const box = sandbox(t);
  const env = { ...box.env, AGENT_ORCHESTRATION_HARNESS: "fixture" };
  const ctx = {
    cwd: box.cwd,
    env,
    assetsPath: box.assets,
    skillVersion: "unknown",
    durable: false,
  };
  mkdirSync(join(box.cwd, ".agents"));
  writeFileSync(join(box.cwd, ".agents/orchestration.md"), "- Repo-name: fixture\n");
  const setup = spawnSync("git", ["init", "-q", box.cwd], { env });
  assert.equal(setup.status, 0, setup.stderr.toString());
  writeFileSync(box.assets, "providers:\n  - id: pool\n    status: ok\n");
  const now = "2026-12-25T12:00:00Z";
  const payload = JSON.stringify({
    providers: [{ providerInstanceId: "pool", canRunChildTask: true, models: ["m1"] }],
  });
  const seed = () => {
    assert.equal(runDiscover(["--from", "-"], { ...ctx, stdin: payload }).exitCode, 0);
  };
  const failure = (message: string, ...args: string[]) =>
    runFailureCommand(
      [
        "--ref",
        "fixture-item",
        "--role",
        "implementer",
        "--provider",
        "pool",
        "--now",
        now,
        ...args,
        message,
      ],
      ctx,
    );
  seed();
  assert.equal(failure("model_not_found", "--dry-run").status, "handled");
  assert.ok(readDiscoveryCache(box.cache));
  assert.equal(failure("context window exceeded").status, "handled");
  assert.ok(readDiscoveryCache(box.cache));
  const failed = failure("model_not_found");
  assert.equal(failed.status, "handled");
  assert.equal(readDiscoveryCache(box.cache), undefined);
  for (const message of [
    "Provider instance is disabled.",
    "Model was not available.",
    "Model does not exist.",
  ]) {
    seed();
    assert.equal(failure(message).status, "handled");
    assert.equal(readDiscoveryCache(box.cache), undefined);
  }
  seed();
  const exhausted = runExhaust(["pool", "provider unavailable", "--now", now], ctx);
  assert.equal(exhausted.status, "handled", exhausted.status === "defer" ? exhausted.reason : "");
  assert.equal(readDiscoveryCache(box.cache), undefined);
});
