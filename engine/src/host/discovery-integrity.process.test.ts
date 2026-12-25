import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { parseYaml, type YamlMap } from "../core/yaml.ts";
import {
  buildDiscoveryCache,
  checkDiscoveryIntegrity,
  discoveryCachePath,
  readDiscoveryCache,
  writeDiscoveryCache,
} from "./entry.ts";

const yaml = (src: string): YamlMap => parseYaml(src) as YamlMap;

function withTempState(run: (stateDir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "discovery-integrity-"));
  try {
    run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

void test("multi-harness caches isolate integrity checks across harnesses", () => {
  withTempState((stateDir) => {
    const env = { XDG_STATE_HOME: stateDir };
    const assets = yaml(`version: 1
providers:
  - id: pool_alpha_1
    status: ok
    probe: { kind: alpha }
  - id: pool_alpha_2
    status: ok
    probe: { kind: alpha }
  - id: pool_beta_1
    status: ok
    probe: { kind: beta }
`);
    const now = new Date("2026-12-25T10:00:00.000Z");
    const t3Path = discoveryCachePath({ harness: "t3", env });
    const codexPath = discoveryCachePath({ harness: "codex", env });

    writeDiscoveryCache(
      t3Path,
      buildDiscoveryCache({
        harness: "t3",
        source: "hook",
        providers: [
          { id: "pool_alpha_1", can_run_child: true, models: ["m1"] },
          { id: "pool_alpha_2", can_run_child: true, models: ["m1"] },
        ],
        assets,
        now,
      }),
    );
    writeDiscoveryCache(
      codexPath,
      buildDiscoveryCache({
        harness: "codex",
        source: "cli",
        providers: [{ id: "pool_beta_1", can_run_child: true, models: ["m2"] }],
        assets,
        now,
      }),
    );

    assert.deepEqual(
      checkDiscoveryIntegrity({
        harness: "codex",
        assets,
        existingCache: readDiscoveryCache(codexPath),
        now,
        offeredPairs: ["pool_beta_1:m2"],
      }),
      { ok: true },
    );
    const partialT3 = checkDiscoveryIntegrity({
      harness: "t3",
      assets,
      existingCache: readDiscoveryCache(t3Path),
      now,
      offeredPairs: ["pool_alpha_1:m1"],
    });
    assert.equal(partialT3.ok, false);
  });
});

void test("clean sandbox integrity check passes without false positives", () => {
  withTempState((stateDir) => {
    const path = discoveryCachePath({ harness: "t3", env: { XDG_STATE_HOME: stateDir } });
    assert.deepEqual(
      checkDiscoveryIntegrity({
        harness: "t3",
        existingCache: readDiscoveryCache(path),
        offeredPairs: ["pool_only:m1"],
      }),
      { ok: true },
    );
  });
});
