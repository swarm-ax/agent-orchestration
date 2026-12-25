import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url)).replace(/\/$/u, "");
const engineRoot = join(repoRoot, "engine");
const buildScript = join(engineRoot, "tooling", "build-node-bundle.ts");

function sha256(data: Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

function runBuild(output: string, envOverride: NodeJS.ProcessEnv = {}, cwd = engineRoot) {
  return spawnSync(process.execPath, [buildScript, output], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...envOverride },
  });
}

await test("build-node-bundle.ts is byte-reproducible, free of build paths/env, and matches --self-check", (t) => {
  const scratch = mkdtempSync(join(tmpdir(), "ao-node-bundle-"));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));

  const version = "0.144.6";
  const tree = "a".repeat(40);
  const outA = join(scratch, "run-a", "agent-orchestration-node.mjs");
  const outB = join(scratch, "run-b", "agent-orchestration-node.mjs");
  const canary = "AO_BUNDLE_CANARY_VALUE_987654321";

  const homeA = join(scratch, "home-a");
  const homeB = join(scratch, "home-b");
  mkdirSync(homeA, { recursive: true });
  mkdirSync(homeB, { recursive: true });

  const buildA = runBuild(outA, {
    AO_BUILD_ENGINE_VERSION: version,
    AO_BUILD_SOURCE_TREE: tree,
    HOME: homeA,
    USER: "builder-a",
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
    TZ: "UTC",
    AO_BUNDLE_CANARY: canary,
  });
  assert.equal(buildA.status, 0, buildA.stderr);

  const buildB = runBuild(
    outB,
    {
      AO_BUILD_ENGINE_VERSION: version,
      AO_BUILD_SOURCE_TREE: tree,
      HOME: homeB,
      USER: "builder-b",
      LANG: "en_US.UTF-8",
      LC_ALL: "en_US.UTF-8",
      TZ: "America/New_York",
      AO_BUNDLE_CANARY: "DIFFERENT_CANARY",
    },
    repoRoot,
  );
  assert.equal(buildB.status, 0, buildB.stderr);

  const bytesA = readFileSync(outA);
  const bytesB = readFileSync(outB);
  assert.ok(bytesA.length > 1024, "bundle unexpectedly small");
  assert.equal(sha256(bytesA), sha256(bytesB));
  assert.ok(bytesA.equals(bytesB), "two builds with identical inputs differed");

  const text = bytesA.toString("utf8");
  assert.equal(text.includes(`${engineRoot}/`), false, "bundle must not contain engineRoot path");
  assert.equal(text.includes(`${repoRoot}/`), false, "bundle must not contain repoRoot path");
  assert.equal(text.includes(canary), false, "bundle must not contain caller env values");
  assert.equal(text.includes(homeA), false, "bundle must not contain HOME path");
  assert.equal(text.includes("builder-a"), false, "bundle must not contain USER value");
  assert.equal(text.includes(scratch), false, "bundle must not contain output path");
  const lines = text.split("\n");
  assert.ok(lines.length > 500, "bundle must not be minified");

  const clean = spawnSync(process.execPath, [outA, "--self-check"], {
    encoding: "utf8",
    env: {},
  });
  assert.equal(clean.status, 0, clean.stderr);
  assert.equal(clean.stderr, "");

  const spoofed = spawnSync(process.execPath, [outA, "--self-check"], {
    encoding: "utf8",
    env: {
      AO_BUILD_ENGINE_VERSION: "9.9.9",
      AO_BUILD_SOURCE_TREE: "f".repeat(40),
    },
  });
  assert.equal(spoofed.status, 0, spoofed.stderr);
  assert.equal(spoofed.stdout, clean.stdout);

  const parsed = JSON.parse(clean.stdout) as Record<string, unknown>;
  assert.deepEqual(parsed, {
    schema: 1,
    engine_version: version,
    source_tree: tree,
    platform: process.platform,
    arch: process.arch,
  });

  const standalone = join(scratch, "skills", "renamed");
  mkdirSync(join(standalone, "scripts"), { recursive: true });
  const catalogPath = join(standalone, "catalog.yaml");
  cpSync(join(repoRoot, "skills", "agent-orchestration", "catalog.yaml"), catalogPath);
  cpSync(join(repoRoot, "skills", "agent-orchestration", "SKILL.md"), join(standalone, "SKILL.md"));
  const stubPy = join(standalone, "scripts", "orch.py");
  writeFileSync(stubPy, "import sys\nsys.exit(97)\n");
  chmodSync(stubPy, 0o755);
  const movedBundle = join(standalone, "scripts", "engine.mjs");
  cpSync(outA, movedBundle);

  const standaloneEnv = {
    PATH: process.env.PATH ?? "",
    HOME: homeA,
    AO_ENGINE: "ts",
    AO_PYTHON_CLI: stubPy,
  };
  const classified = spawnSync(
    process.execPath,
    [
      movedBundle,
      "classify",
      "--size",
      "1",
      "--uncertainty",
      "1",
      "--deps",
      "1",
      "--consequences",
      "1",
      "--verification",
      "1",
      "--coordination",
      "1",
    ],
    { cwd: scratch, encoding: "utf8", env: standaloneEnv },
  );
  assert.equal(classified.status, 0, classified.stderr);
  assert.equal(classified.stderr, "");
  assert.match(classified.stdout, /^complexity: hard /u);

  const catalogModel = /-\s+id:\s+([^\s#]+)/u.exec(readFileSync(catalogPath, "utf8"))?.[1] ?? "";
  assert.ok(catalogModel !== "", "expected at least one model id in catalog.yaml");
  const policy = spawnSync(
    process.execPath,
    [movedBundle, "policy", "--context-tokens", "1000", "--context-model", catalogModel],
    { cwd: scratch, encoding: "utf8", env: standaloneEnv },
  );
  assert.equal(policy.status, 0, policy.stderr);
  assert.equal(policy.stderr, "");
  assert.match(policy.stdout, /^action: keep context /mu);
});
