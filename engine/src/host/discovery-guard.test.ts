import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { parseYaml, type YamlMap } from "../core/yaml.ts";
import {
  admitDiscovery,
  buildDiscoveryCache,
  DISCOVERY_ADMISSION_TRANSITIONS,
  discoveryCachePath,
  missingCacheAction,
  readDiscoveryCache,
  transitionAdmission,
  writeDiscoveryCache,
  type AdmissionEvent,
  type AdmissionState,
} from "./entry.ts";

const yaml = (src: string): YamlMap => parseYaml(src) as YamlMap;
const NOW = new Date("2026-12-25T10:00:00.000Z");

function withTempDir(run: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "discovery-guard-"));
  try {
    run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

void test("state x event transition matrix covers all 18 pairs and preserves state on rejection", () => {
  const matrix: readonly [AdmissionState, AdmissionEvent, AdmissionState | "illegal-transition"][] =
    [
      ["pending", "admit_inline", "admitted"],
      ["pending", "admit_file", "admitted"],
      ["pending", "admit_cache", "admitted"],
      ["pending", "hold_missing_cache", "held"],
      ["pending", "hold_conflicting_cache", "held"],
      ["pending", "hold_cross_family_omission", "held"],
      ["admitted", "admit_inline", "illegal-transition"],
      ["admitted", "admit_file", "illegal-transition"],
      ["admitted", "admit_cache", "illegal-transition"],
      ["admitted", "hold_missing_cache", "illegal-transition"],
      ["admitted", "hold_conflicting_cache", "illegal-transition"],
      ["admitted", "hold_cross_family_omission", "illegal-transition"],
      ["held", "admit_inline", "illegal-transition"],
      ["held", "admit_file", "illegal-transition"],
      ["held", "admit_cache", "illegal-transition"],
      ["held", "hold_missing_cache", "illegal-transition"],
      ["held", "hold_conflicting_cache", "illegal-transition"],
      ["held", "hold_cross_family_omission", "illegal-transition"],
    ];
  assert.equal(Object.keys(DISCOVERY_ADMISSION_TRANSITIONS).length, 3);
  for (const [state, event, expected] of matrix) {
    const res = transitionAdmission(state, event);
    if (expected === "illegal-transition") {
      assert.deepEqual(res, { ok: false, error: "illegal-transition", state, event });
    } else {
      assert.deepEqual(res, { ok: true, state: expected });
    }
  }
});

void test("select with omitted --available reads fresh cache, handles offline fallback, and holds when missing", () => {
  withTempDir((dir) => {
    const env = { XDG_STATE_HOME: dir, T3CODE_THREAD_ID: "t-1" };
    const missing = admitDiscovery({
      command: "select",
      argv: ["--complexity", "standard", "--risk", "low"],
      env,
      cwd: dir,
      now: NOW,
    });
    assert.equal(missing.kind, "held");
    assert.equal(missing.event, "hold_missing_cache");
    assert.equal(missing.stdout, `${missingCacheAction("t3")}\n`);

    const cachePath = discoveryCachePath({ harness: "t3", env });
    writeDiscoveryCache(
      cachePath,
      buildDiscoveryCache({
        harness: "t3",
        source: "file",
        providers: [
          { id: "pool_alpha_1", can_run_child: true, models: ["m1"] },
          { id: "pool_beta_1", can_run_child: true, models: ["m2"] },
        ],
        now: NOW,
      }),
    );

    const fresh = admitDiscovery({
      command: "select",
      argv: ["--complexity", "standard", "--risk", "low"],
      env,
      cwd: dir,
      now: new Date(NOW.getTime() + 60_000),
    });
    assert.equal(fresh.kind, "admitted");
    assert.equal(fresh.event, "admit_cache");
    assert.equal(fresh.cachePath, cachePath);
    assert.deepEqual(fresh.pairs, ["pool_alpha_1:m1", "pool_beta_1:m2"]);

    const expired = admitDiscovery({
      command: "select",
      argv: ["--complexity", "standard", "--risk", "low"],
      env,
      cwd: dir,
      now: new Date(NOW.getTime() + 604_801_000),
    });
    assert.equal(expired.kind, "held");
    assert.equal(expired.event, "hold_missing_cache");

    const offline = admitDiscovery({
      command: "select",
      argv: ["--complexity", "standard", "--risk", "low"],
      env: { ...env, AO_OFFLINE: "1" },
      cwd: dir,
      now: new Date(NOW.getTime() + 604_801_000),
    });
    assert.equal(offline.kind, "admitted");
    assert.equal(offline.event, "admit_cache");
    assert.ok((offline.offlineNote ?? "").includes("AO_OFFLINE=1"));

    const override = admitDiscovery({
      command: "select",
      argv: ["--override", "pool_alpha_1:m1@high", "--reason", "owner"],
      env,
      cwd: dir,
      now: new Date(NOW.getTime() + 604_801_000),
    });
    assert.equal(override.kind, "passthrough");
  });
});

void test("select admits explicit offers silently and launch advises when a file omits a pool", () => {
  withTempDir((dir) => {
    const env = { XDG_STATE_HOME: dir, T3CODE_THREAD_ID: "t-1" };
    const assets = yaml(`version: 1
providers:
  - id: pool_alpha_1
    status: ok
    probe: { kind: alpha }
    aliases: { t3: [alpha_one] }
  - id: pool_alpha_2
    status: ok
    probe: { kind: alpha }
  - id: pool_beta_1
    status: ok
    probe: { kind: beta }
`);
    const siblingAdv = admitDiscovery({
      command: "select",
      argv: ["--available", "alpha_one:m1", "--complexity", "standard", "--risk", "low"],
      env,
      cwd: dir,
      assets,
      now: NOW,
    });
    assert.equal(siblingAdv.kind, "admitted");
    assert.equal(siblingAdv.event, "admit_inline");
    assert.equal(siblingAdv.offlineNote, undefined);

    const excluded = admitDiscovery({
      command: "select",
      argv: ["--available", "alpha_one:m1", "--exclude-provider", "pool_alpha_2"],
      env,
      cwd: dir,
      assets,
      now: NOW,
    });
    assert.equal(excluded.kind, "admitted");
    assert.equal(excluded.event, "admit_inline");
    assert.equal(excluded.offlineNote, undefined);
    assert.deepEqual(excluded.excludeProviders, ["pool_alpha_2"]);

    const cachePath = discoveryCachePath({ harness: "t3", env });
    writeDiscoveryCache(
      cachePath,
      buildDiscoveryCache({
        harness: "t3",
        source: "file",
        providers: [
          { id: "pool_alpha_1", can_run_child: true, models: ["m1"] },
          { id: "pool_alpha_2", can_run_child: true, models: ["m1"] },
          { id: "pool_beta_1", can_run_child: true, models: ["m2"] },
        ],
        assets,
        now: NOW,
      }),
    );

    const plainFile = join(dir, "pairs.txt");
    writeFileSync(plainFile, "pool_alpha_1:m1\npool_alpha_2:m1\n", "utf8");
    const plainAdv = admitDiscovery({
      command: "launch",
      argv: ["task.yaml", "--available", `@${plainFile}`],
      env,
      cwd: dir,
      assets,
      now: NOW,
    });
    assert.equal(plainAdv.kind, "admitted");
    assert.equal(plainAdv.event, "admit_file");
    assert.ok((plainAdv.offlineNote ?? "").startsWith("note:"));
    assert.ok((plainAdv.offlineNote ?? "").includes("pool_beta_1"));
    assert.equal(readDiscoveryCache(cachePath)?.pairs.length, 3);
  });
});

void test("check/probe auto-saves valid structured @file and holds without saving on sibling omission", () => {
  withTempDir((dir) => {
    const env = { XDG_STATE_HOME: dir, T3CODE_THREAD_ID: "t-1" };
    const assets = yaml(`version: 1
providers:
  - id: pool_alpha_1
    status: ok
    probe: { kind: alpha }
  - id: pool_alpha_2
    status: ok
    probe: { kind: alpha }
`);
    const cachePath = discoveryCachePath({ harness: "t3", env });
    const badCap = join(dir, "bad.json");
    writeFileSync(
      badCap,
      JSON.stringify({
        providers: [{ providerInstanceId: "pool_alpha_1", canRunChildTask: true, models: ["m1"] }],
      }),
      "utf8",
    );
    const skipped = admitDiscovery({
      command: "probe",
      argv: ["--available", `@${badCap}`],
      env,
      cwd: dir,
      assets,
      now: NOW,
    });
    assert.equal(skipped.kind, "admitted");
    assert.ok((skipped.offlineNote ?? "").startsWith("note:"));
    assert.equal(readDiscoveryCache(cachePath), undefined);

    const goodCap = join(dir, "good.json");
    writeFileSync(
      goodCap,
      JSON.stringify({
        providers: [
          { providerInstanceId: "pool_alpha_1", canRunChildTask: true, models: ["m1"] },
          { providerInstanceId: "pool_alpha_2", canRunChildTask: false, models: ["m1"] },
        ],
      }),
      "utf8",
    );
    const ok = admitDiscovery({
      command: "check",
      argv: ["--available", `@${goodCap}`],
      env,
      cwd: dir,
      assets,
      now: NOW,
    });
    assert.equal(ok.kind, "admitted");
    assert.equal(ok.event, "admit_file");
    const saved = readDiscoveryCache(cachePath);
    assert.ok(saved !== undefined);
    assert.deepEqual(saved.pairs, ["pool_alpha_1:m1"]);
    assert.equal(saved.providers.length, 2);
  });
});

void test("guard mutant killers: every guard branch distinguishes hold vs admit", () => {
  withTempDir((dir) => {
    const env = { XDG_STATE_HOME: dir, T3CODE_THREAD_ID: "t-1" };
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
    assert.equal(
      admitDiscovery({ command: "select", argv: [], env, cwd: dir, assets, now: NOW }).kind,
      "held",
    );
    assert.equal(
      admitDiscovery({ command: "check", argv: [], env, cwd: dir, assets, now: NOW }).kind,
      "passthrough",
    );
    const escAdv = admitDiscovery({
      command: "escalate",
      argv: ["--available", "pool_alpha_1:m1"],
      env,
      cwd: dir,
      assets,
      now: NOW,
    });
    assert.equal(escAdv.kind, "admitted");
    assert.ok((escAdv.offlineNote ?? "").includes("pool_alpha_2"));
    const scopedAssets = yaml(`version: 1
harnesses:
  t3:
    providers:
      pool_alpha_1: {}
providers:
  - id: pool_alpha_1
    status: ok
  - id: pool_beta_1
    status: ok
`);
    const cachePath = discoveryCachePath({ harness: "t3", env });
    writeDiscoveryCache(
      cachePath,
      buildDiscoveryCache({
        harness: "t3",
        source: "file",
        providers: [
          { id: "pool_alpha_1", can_run_child: true, models: ["m1"] },
          { id: "pool_beta_1", can_run_child: true, models: ["m2"] },
        ],
        assets: scopedAssets,
        now: NOW,
      }),
    );
    const scoped = admitDiscovery({
      command: "select",
      argv: [],
      env,
      cwd: dir,
      assets: scopedAssets,
      now: NOW,
    });
    assert.equal(scoped.kind, "admitted");
    assert.deepEqual(scoped.pairs, ["pool_alpha_1:m1"]);
  });
});

void test("F1-F7: review findings on discovery-guard", () => {
  withTempDir((dir) => {
    const env = { XDG_STATE_HOME: dir, T3CODE_THREAD_ID: "t-1" };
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
    const cachePath = discoveryCachePath({ harness: "t3", env });
    writeDiscoveryCache(
      cachePath,
      buildDiscoveryCache({
        harness: "t3",
        source: "file",
        providers: [
          { id: "pool_alpha_1", can_run_child: true, models: ["m1"] },
          { id: "pool_alpha_2", can_run_child: true, models: ["m1"] },
          { id: "pool_beta_1", can_run_child: true, models: ["m2"] },
        ],
        assets,
        now: NOW,
      }),
    );

    const escAdv = admitDiscovery({
      command: "escalate",
      argv: ["--available", "pool_alpha_1:m1"],
      env,
      cwd: dir,
      assets,
      now: NOW,
    });
    assert.equal(escAdv.kind, "admitted");
    assert.ok(!(escAdv.offlineNote ?? "").includes("--exclude-provider"));
    assert.ok((escAdv.offlineNote ?? "").includes("rerun escalate without --available"));

    const landAdv = admitDiscovery({
      command: "land-check",
      argv: ["--available", "pool_alpha_1:m1"],
      env,
      cwd: dir,
      assets,
      now: NOW,
    });
    assert.equal(landAdv.kind, "admitted");
    assert.ok(!(landAdv.offlineNote ?? "").includes("--exclude-provider"));

    const revOverrideInline = admitDiscovery({
      command: "select",
      argv: [
        "--role",
        "reviewer",
        "--implementer",
        "m1",
        "--override",
        "pool_beta_1:m2@high",
        "--reason",
        "owner",
        "--available",
        "pool_alpha_1:m1",
      ],
      env,
      cwd: dir,
      assets,
      now: NOW,
    });
    assert.notEqual(revOverrideInline.kind, "held");

    const revOverrideOmitted = admitDiscovery({
      command: "select",
      argv: [
        "--role",
        "reviewer",
        "--implementer",
        "m1",
        "--override",
        "pool_beta_1:m2@high",
        "--reason",
        "owner",
      ],
      env,
      cwd: dir,
      assets,
      now: NOW,
    });
    assert.equal(revOverrideOmitted.kind, "admitted");
    assert.equal(revOverrideOmitted.event, "admit_cache");
    assert.equal(revOverrideOmitted.cachePath, cachePath);

    const noHarness = admitDiscovery({
      command: "select",
      argv: ["--complexity", "standard", "--risk", "low"],
      env: { XDG_STATE_HOME: dir },
      cwd: dir,
      assets,
      now: NOW,
    });
    assert.equal(noHarness.kind, "passthrough");

    const partialSpec = join(dir, "partial.launch.yaml");
    writeFileSync(partialSpec, "available: pool_alpha_1:m1\n", "utf8");
    const launchPartial = admitDiscovery({
      command: "launch",
      argv: [partialSpec],
      env,
      cwd: dir,
      assets,
      now: NOW,
    });
    assert.equal(launchPartial.kind, "admitted");
    assert.ok((launchPartial.offlineNote ?? "").startsWith("note:"));

    const fullSpec = join(dir, "full.launch.yaml");
    writeFileSync(
      fullSpec,
      "available:\n  - pool_alpha_1:m1\n  - pool_alpha_2:m1\n  - pool_beta_1:m2\n",
      "utf8",
    );
    const launchFull = admitDiscovery({
      command: "launch",
      argv: [fullSpec],
      env,
      cwd: dir,
      assets,
      now: NOW,
    });
    assert.equal(launchFull.kind, "admitted");
    assert.equal(launchFull.event, "admit_inline");
    assert.equal(launchFull.cachePath, undefined);

    const roState = join(dir, "ro-state");
    mkdirSync(roState, { mode: 0o500 });
    const capFile = join(dir, "cap.json");
    writeFileSync(
      capFile,
      JSON.stringify({
        providers: [
          { providerInstanceId: "pool_alpha_1", canRunChildTask: true, models: ["m1"] },
          { providerInstanceId: "pool_alpha_2", canRunChildTask: true, models: ["m1"] },
          { providerInstanceId: "pool_beta_1", canRunChildTask: true, models: ["m2"] },
        ],
      }),
      "utf8",
    );
    try {
      const roSave = admitDiscovery({
        command: "check",
        argv: ["--available", `@${capFile}`],
        env: { XDG_STATE_HOME: roState, T3CODE_THREAD_ID: "t-1" },
        cwd: dir,
        assets,
        now: NOW,
      });
      assert.equal(roSave.kind, "admitted");
      assert.ok((roSave.offlineNote ?? "").includes("could not save discovery cache"));
    } finally {
      chmodSync(roState, 0o700);
    }

    assert.equal(
      Object.keys(DISCOVERY_ADMISSION_TRANSITIONS.pending).includes("hold_invalid_input"),
      false,
    );

    const changedAssets = yaml(`version: 1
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
  - id: pool_gamma_1
    status: ok
    probe: { kind: gamma }
`);
    const offlineChanged = admitDiscovery({
      command: "select",
      argv: ["--complexity", "standard", "--risk", "low"],
      env: { ...env, AO_OFFLINE: "1" },
      cwd: dir,
      assets: changedAssets,
      now: new Date(NOW.getTime() + 604_801_000),
    });
    assert.equal(offlineChanged.kind, "held");

    const codexCachePath = discoveryCachePath({ harness: "codex", env });
    writeDiscoveryCache(
      codexCachePath,
      buildDiscoveryCache({
        harness: "codex",
        source: "file",
        providers: [
          { id: "pool_beta_1", can_run_child: true, models: ["m2"] },
          { id: "pool_gamma_1", can_run_child: true, models: ["m3"] },
        ],
        assets: changedAssets,
        now: NOW,
      }),
    );

    const crossOmit = admitDiscovery({
      command: "launch",
      argv: ["--harness", "codex", "task.yaml"],
      env,
      cwd: dir,
      assets: changedAssets,
      now: NOW,
    });
    assert.equal(crossOmit.kind, "passthrough");

    const crossPartial = admitDiscovery({
      command: "launch",
      argv: ["--harness", "codex", "--available", "pool_beta_1:m2", "task.yaml"],
      env,
      cwd: dir,
      assets: changedAssets,
      now: NOW,
    });
    assert.equal(crossPartial.kind, "admitted");
    const crossNote = crossPartial.offlineNote ?? "";
    assert.ok(!crossNote.includes("rerun without --available"));
    assert.ok(crossNote.includes(`pass --available @${codexCachePath}`));
    assert.ok(crossNote.includes("pool_gamma_1"));
    assert.ok(!crossNote.includes("pool_alpha_1"));

    const crossNoChildCache = admitDiscovery({
      command: "launch",
      argv: ["--harness", "claude", "--available", "pool_beta_1:m2", "task.yaml"],
      env,
      cwd: dir,
      assets: changedAssets,
      now: NOW,
    });
    assert.equal(crossNoChildCache.kind, "admitted");
  });
});
