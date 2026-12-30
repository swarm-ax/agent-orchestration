import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { runSelect } from "../commands-routing/select.ts";
import { parseYaml, type YamlMap } from "../core/yaml.ts";
import {
  buildDiscoveryCache,
  discoveryCachePath,
  readDiscoveryCache,
  writeDiscoveryCache,
} from "./entry.ts";

const yaml = (src: string): YamlMap => parseYaml(src) as YamlMap;

function withTempState(run: (stateDir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "discovery-store-"));
  try {
    run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

void test("atomic 0600 write, roundtrip read, no temp leftovers, symlink refused", () => {
  withTempState((stateDir) => {
    const env = { XDG_STATE_HOME: stateDir };
    const path = discoveryCachePath({ harness: "t3", env });
    const cache = buildDiscoveryCache({
      harness: "t3",
      source: "file",
      providers: [
        { id: "pool_alpha_1", can_run_child: true, models: ["model-1", "model-2"] },
        { id: "pool_alpha_2", can_run_child: false, models: ["model-1"] },
      ],
      now: new Date("2026-12-25T10:00:00.000Z"),
    });
    writeDiscoveryCache(path, cache);
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.deepEqual(readdirSync(dirname(path)), ["t3.json"]);

    const loaded = readDiscoveryCache(path);
    assert.deepEqual(loaded, cache);
    const rawText = readFileSync(path, "utf8");
    assert.ok(rawText.includes('"canRunChildTask": true'));
    assert.ok(rawText.includes('"can_run_child": true'));

    const link = join(stateDir, "link.json");
    symlinkSync(path, link);
    assert.equal(readDiscoveryCache(link), undefined);
  });
});

void test("multi-harness and remote-environment caches stay isolated", () => {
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
    const t3Local = discoveryCachePath({ harness: "t3", env });
    const t3Remote = discoveryCachePath({ harness: "t3", environmentId: "remote-box", env });
    const codexLocal = discoveryCachePath({ harness: "codex", env });

    writeDiscoveryCache(
      t3Local,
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
      t3Remote,
      buildDiscoveryCache({
        harness: "t3",
        environmentId: "remote-box",
        source: "file",
        providers: [{ id: "pool_beta_1", can_run_child: true, models: ["m2"] }],
        assets,
        now,
      }),
    );
    writeDiscoveryCache(
      codexLocal,
      buildDiscoveryCache({
        harness: "codex",
        source: "cli",
        providers: [{ id: "pool_beta_1", can_run_child: true, models: ["m2"] }],
        assets,
        now,
      }),
    );

    const loadedT3 = readDiscoveryCache(t3Local);
    const loadedRemote = readDiscoveryCache(t3Remote);
    const loadedCodex = readDiscoveryCache(codexLocal);
    assert.deepEqual(loadedT3?.pairs, ["pool_alpha_1:m1", "pool_alpha_2:m1"]);
    assert.deepEqual(loadedRemote?.pairs, ["pool_beta_1:m2"]);
    assert.equal(loadedRemote.environment_id, "remote-box");
    assert.deepEqual(loadedCodex?.pairs, ["pool_beta_1:m2"]);
  });
});

void test("clean sandbox has no cache on disk", () => {
  withTempState((stateDir) => {
    const path = discoveryCachePath({ harness: "t3", env: { XDG_STATE_HOME: stateDir } });
    assert.equal(readDiscoveryCache(path), undefined);
  });
});

void test("F8: FIFO is stat'd before open and never opened in cache reader or @file", () => {
  withTempState((stateDir) => {
    const fifo = join(stateDir, "pipe.json");
    const mk = spawnSync("mkfifo", [fifo]);
    assert.equal(mk.status, 0);
    assert.equal(readDiscoveryCache(fifo), undefined);
    const res = runSelect(
      ["--available", `@${fifo}`, "--complexity", "standard", "--risk", "low"],
      {
        cwd: stateDir,
        assetsPath: join(stateDir, "assets.yaml"),
        repoRoot: "",
        env: {},
      },
    );
    assert.deepEqual(res, {
      kind: "handled",
      exitCode: 1,
      stdout:
        `error: --available file ${fifo} cannot be read safely\n` +
        "action: provide a readable regular --available file of at most 1 MiB and rerun the command\n",
      stderr: "",
    });
  });
});
