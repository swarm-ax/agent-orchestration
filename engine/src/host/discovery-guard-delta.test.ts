import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { parseYaml, type YamlMap } from "../core/yaml.ts";
import {
  admitDiscovery,
  buildDiscoveryCache,
  discoveryCachePath,
  writeDiscoveryCache,
} from "./entry.ts";

const yaml = (src: string): YamlMap => parseYaml(src) as YamlMap;
const NOW = new Date("2026-12-25T10:00:00.000Z");

function withTempDir(run: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "disc-delta-"));
  try {
    run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

void test("R1-R4: launch boolean flags, cross-harness spec guard, non-discover --replace, spec hold wording", () => {
  withTempDir((dir) => {
    const env = { XDG_STATE_HOME: dir, T3CODE_THREAD_ID: "t-1" };
    const assets = yaml(`version: 1
providers:
  - id: pool_alpha_1
    status: ok
    probe: { kind: alpha }
  - id: pool_beta_1
    status: ok
    probe: { kind: beta }
  - id: pool_gamma_1
    status: ok
    probe: { kind: gamma }
  - id: pool_gamma_2
    status: ok
    probe: { kind: gamma }
`);
    const t3Cache = discoveryCachePath({ harness: "t3", env });
    writeDiscoveryCache(
      t3Cache,
      buildDiscoveryCache({
        harness: "t3",
        source: "file",
        providers: [
          { id: "pool_alpha_1", can_run_child: true, models: ["m1"] },
          { id: "pool_beta_1", can_run_child: true, models: ["m2"] },
        ],
        assets,
        now: NOW,
      }),
    );
    const codexCache = discoveryCachePath({ harness: "codex", env });
    writeDiscoveryCache(
      codexCache,
      buildDiscoveryCache({
        harness: "codex",
        source: "file",
        providers: [
          { id: "pool_beta_1", can_run_child: true, models: ["m2"] },
          { id: "pool_gamma_1", can_run_child: true, models: ["m3"] },
        ],
        assets,
        now: NOW,
      }),
    );

    const fullSpec = join(dir, "full.launch.yaml");
    writeFileSync(fullSpec, "available: pool_alpha_1:m1,pool_beta_1:m2\n", "utf8");
    for (const flag of [
      "--no-probe",
      "--print-brief",
      "--full",
      "--doc-review",
      "--no-doc-review",
    ]) {
      const res = admitDiscovery({
        command: "launch",
        argv: [flag, fullSpec],
        env,
        cwd: dir,
        assets,
        now: NOW,
      });
      assert.equal(res.kind, "admitted", flag);
      assert.equal(res.event, "admit_inline", flag);
      assert.equal(res.cachePath, undefined, flag);
    }

    const crossSpec = join(dir, "cross.launch.yaml");
    writeFileSync(crossSpec, "harness: codex\navailable: pool_beta_1:m2\n", "utf8");
    const r2 = admitDiscovery({
      command: "launch",
      argv: [crossSpec],
      env,
      cwd: dir,
      assets,
      now: NOW,
    });
    assert.equal(r2.kind, "admitted");
    const r2Note = r2.offlineNote ?? "";
    assert.ok(r2Note.includes("pool_gamma_1"));
    assert.ok(!r2Note.includes("rerun without --available"));
    assert.ok(r2Note.includes(`--available @${codexCache}`), r2Note);
    assert.ok(!r2Note.includes(`or @${codexCache}`), r2Note);
    assert.ok(r2Note.includes("available:"));

    const crossSiblingSpec = join(dir, "cross-sib.launch.yaml");
    writeFileSync(
      crossSiblingSpec,
      "harness: codex\navailable: pool_beta_1:m2,pool_gamma_1:m3\n",
      "utf8",
    );
    const r2Sib = admitDiscovery({
      command: "launch",
      argv: [crossSiblingSpec],
      env,
      cwd: dir,
      assets,
      now: NOW,
    });
    assert.equal(r2Sib.kind, "admitted");
    assert.equal(r2Sib.offlineNote, undefined);

    const dropFile = join(dir, "drop.json");
    writeFileSync(
      dropFile,
      JSON.stringify({
        providers: [{ providerInstanceId: "pool_alpha_1", canRunChildTask: true, models: ["m1"] }],
      }),
      "utf8",
    );
    const r3 = admitDiscovery({
      command: "escalate",
      argv: ["--available", `@${dropFile}`],
      env,
      cwd: dir,
      assets,
      now: NOW,
    });
    assert.equal(r3.kind, "admitted");
    assert.ok(!(r3.offlineNote ?? "").includes("or pass --replace to overwrite"));
    assert.ok((r3.offlineNote ?? "").includes("pool_beta_1"));

    const partialSpec = join(dir, "partial.launch.yaml");
    writeFileSync(partialSpec, "available: pool_alpha_1:m1\n", "utf8");
    const r4 = admitDiscovery({
      command: "launch",
      argv: [partialSpec],
      env,
      cwd: dir,
      assets,
      now: NOW,
    });
    assert.equal(r4.kind, "admitted");
    const r4Note = r4.offlineNote ?? "";
    assert.ok(!r4Note.includes("rerun without --available"));
    assert.ok(r4Note.includes("available:"));
  });
});

void test("B2a §5.5: check and probe never hold; save only intact @file.json, else skip save with note:", () => {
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
    const sibBad = join(dir, "sib-bad.json");
    writeFileSync(
      sibBad,
      JSON.stringify({
        providers: [{ providerInstanceId: "pool_alpha_1", canRunChildTask: true, models: ["m1"] }],
      }),
      "utf8",
    );
    const plainFile = join(dir, "pairs.txt");
    writeFileSync(plainFile, "pool_alpha_1:m1\n", "utf8");

    for (const cmd of ["probe", "check"] as const) {
      const rSib = admitDiscovery({
        command: cmd,
        argv: ["--available", `@${sibBad}`],
        env,
        cwd: dir,
        assets,
        now: NOW,
      });
      assert.equal(rSib.kind, "admitted", `${cmd} sibling omission must not hold`);
      const sibNote = rSib.offlineNote ?? "";
      assert.ok(sibNote.startsWith("note:"), `${cmd} note=${sibNote}`);
      assert.ok(!sibNote.includes("rerun check without --available"), sibNote);
      assert.ok(!sibNote.includes("scripts/orch discover"), sibNote);

      const rPlain = admitDiscovery({
        command: cmd,
        argv: ["--available", `@${plainFile}`],
        env,
        cwd: dir,
        assets,
        now: NOW,
      });
      assert.equal(rPlain.kind, "admitted", `${cmd} plain file must not hold`);
      const plainNote = rPlain.offlineNote ?? "";
      assert.ok(plainNote.startsWith("note:"), `${cmd} plain note=${plainNote}`);
      assert.ok(!plainNote.includes("rerun check without --available"), plainNote);
    }

    const goodFile = join(dir, "good.json");
    writeFileSync(
      goodFile,
      JSON.stringify({
        providers: [
          { providerInstanceId: "pool_alpha_1", canRunChildTask: true, models: ["m1"] },
          { providerInstanceId: "pool_alpha_2", canRunChildTask: true, models: ["m1"] },
          { providerInstanceId: "pool_beta_1", canRunChildTask: true, models: ["m2"] },
        ],
      }),
      "utf8",
    );
    const rPrev = admitDiscovery({
      command: "check",
      argv: ["--available", `@${goodFile}`, "--previous-discovery", sibBad],
      env,
      cwd: dir,
      assets,
      now: NOW,
    });
    assert.equal(rPrev.kind, "passthrough");
    assert.equal(
      admitDiscovery({
        command: "probe",
        argv: ["--available", `@${goodFile}`],
        env,
        cwd: dir,
        assets,
        now: NOW,
      }).kind,
      "admitted",
    );

    const dropFile = join(dir, "drop.json");
    writeFileSync(
      dropFile,
      JSON.stringify({
        providers: [
          { providerInstanceId: "pool_alpha_1", canRunChildTask: true, models: ["m1"] },
          { providerInstanceId: "pool_alpha_2", canRunChildTask: true, models: ["m1"] },
        ],
      }),
      "utf8",
    );
    for (const cmd of ["probe", "check"] as const) {
      const rDrop = admitDiscovery({
        command: cmd,
        argv: ["--available", `@${dropFile}`],
        env,
        cwd: dir,
        assets,
        now: NOW,
      });
      assert.equal(rDrop.kind, "admitted", `${cmd} regression must not hold`);
      const dropNote = rDrop.offlineNote ?? "";
      assert.ok(dropNote.startsWith("note:"), `${cmd} drop note=${dropNote}`);
      assert.ok(!dropNote.includes("scripts/orch discover"), dropNote);
    }
    assert.equal(cachePath.endsWith("t3.json"), true);
  });
});

void test("X15(d): non-validSeg TypeError from assets.get propagates out of admitDiscovery", () => {
  const brokenAssets = {
    get(): never {
      throw new TypeError("boom-assets-get");
    },
  } as unknown as YamlMap;
  assert.throws(
    () =>
      admitDiscovery({
        command: "select",
        argv: ["--available", "claude:claude-opus-5-5"],
        env: { T3CODE_THREAD_ID: "t-x15d" },
        cwd: tmpdir(),
        assets: brokenAssets,
        now: NOW,
      }),
    { name: "TypeError", message: "boom-assets-get" },
  );
});

void test("#1965: invalid harness/env + full @caps.json with canRunChildTask:false sibling admits", () => {
  withTempDir((dir) => {
    const assets = yaml(`version: 1
providers:
  - id: pool_alpha_1
    status: ok
    probe: { kind: alpha }
  - id: pool_alpha_2
    status: ok
    probe: { kind: alpha }
`);
    const fullCaps = join(dir, "full-unrunnable-sib.json");
    writeFileSync(
      fullCaps,
      JSON.stringify({
        providers: [
          { providerInstanceId: "pool_alpha_1", canRunChildTask: true, models: ["m1"] },
          { providerInstanceId: "pool_alpha_2", canRunChildTask: false, models: ["m1"] },
        ],
      }),
      "utf8",
    );
    for (const [label, env, globalHarness] of [
      [
        "space harness",
        { XDG_STATE_HOME: dir, AGENT_ORCHESTRATION_HARNESS: "my harness" },
        undefined,
      ],
      [
        "colon envId",
        { XDG_STATE_HOME: dir, T3CODE_THREAD_ID: "t-1", T3_ENVIRONMENT_ID: "env:1" },
        undefined,
      ],
      ["slash --harness", { XDG_STATE_HOME: dir }, "a/b"],
    ] as const) {
      for (const cmd of ["select", "escalate", "land-check", "launch", "probe"] as const) {
        const res = admitDiscovery({
          command: cmd,
          argv: ["--available", `@${fullCaps}`],
          env,
          cwd: dir,
          globalHarness,
          assets,
          now: NOW,
        });
        assert.equal(res.kind, "admitted", `${label} ${cmd}: got ${JSON.stringify(res)}`);
      }
    }
  });
});
