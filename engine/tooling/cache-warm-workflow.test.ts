import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const ROOT = join(import.meta.dirname, "../..");
const READ = (rel: string): string => readFileSync(join(ROOT, rel), "utf8");

function readField(text: string, label: string): string {
  const match = new RegExp(`^\\s*key:\\s*(${label}-[^\\n]+)$`, "mu").exec(text);
  assert.ok(match !== null && match[1] !== undefined, `missing ${label} cache key`);
  return match[1].trim();
}

function readAllKeys(text: string, label: string): string[] {
  return [...text.matchAll(new RegExp(`^\\s*key:\\s*(${label}-[^\\n]+)$`, "gmu"))].map((m) =>
    (m[1] ?? "").trim(),
  );
}

function readPathBlock(text: string, keyValue: string): string {
  const escaped = keyValue.replaceAll(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const single = new RegExp(
    `^([ \\t]*)path:\\s*([^|\\n][^\\n]*)\\n\\1key:\\s*${escaped}$`,
    "mu",
  ).exec(text);
  if (single !== null && single[2] !== undefined) return single[2].trim();
  const multi = new RegExp(
    `^([ \\t]*)path:\\s*(?:&[\\w-]+\\s*)?\\|\\n((?:\\1[ \\t]+[^\\n]+\\n)+)\\1key:\\s*${escaped}$`,
    "mu",
  ).exec(text);
  assert.ok(multi !== null && multi[2] !== undefined, `missing path block for key ${keyValue}`);
  return multi[2]
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .join("\n");
}

function checkCacheWarm(
  warm: string,
  typescript: string,
  native: string,
  rulesetRaw: string,
): void {
  const ruleset = JSON.parse(rulesetRaw) as {
    rules: { type: string; parameters?: { required_status_checks?: { context: string }[] } }[];
  };
  const requiredChecks = new Set(
    ruleset.rules
      .filter((r) => r.type === "required_status_checks")
      .flatMap((r) => r.parameters?.required_status_checks?.map((c) => c.context) ?? []),
  );

  // Trigger scope: push to main only; no push trigger on the suite workflows.
  const warmOn = /\non:\n([\s\S]*?)\n\n/u.exec(warm)?.[1] ?? "";
  assert.match(
    warmOn,
    /^  push:\n    branches: \[main\]$/u,
    "cache-warm must run only on push: main",
  );
  assert.doesNotMatch(typescript, /\n  push:/u, "typescript.yml must not trigger on push");
  assert.doesNotMatch(native, /\n  push:/u, "native-engine.yml must not trigger on push");

  // Safety, permissions, concurrency, and no heavy work or out-of-scope caches.
  const warmCode = warm
    .split("\n")
    .filter((line) => !/^\s*#/u.test(line))
    .join("\n")
    .replaceAll(/(?:^|[ \t])#[^\n]*/gmu, "");
  assert.match(warm, /\npermissions:\n  contents: read\n/u, "cache-warm must be read-only");
  assert.match(
    warm,
    /\nconcurrency:\n  group: cache-warm-\$\{\{ github\.ref \}\}\n  cancel-in-progress: true\n/u,
    "cache-warm must cancel superseded runs",
  );
  assert.match(warm, /\n    runs-on: ubuntu-22\.04\n/u, "cache-warm must match native apt runner");
  for (const forbidden of [
    "native-toolchain",
    "native-compiler",
    "scriptc",
    "ziglang",
    "zig ",
    "native-build",
    "pip install",
    "run-tests.ts",
    "pytest",
    "unittest",
  ]) {
    assert.ok(!warmCode.includes(forbidden), `cache-warm must not contain ${forbidden}`);
  }

  // Job and workflow names must not collide with any required status check.
  const workflowName = /^name:\s*(.+)$/mu.exec(warm)?.[1]?.trim() ?? "";
  assert.ok(
    !requiredChecks.has(workflowName),
    `workflow name collides with required check: ${workflowName}`,
  );
  const jobsSection = warm.split("\njobs:\n")[1] ?? "";
  for (const match of jobsSection.matchAll(/^  ([\w-]+):\n/gmu)) {
    const jobId = match[1] ?? "";
    assert.ok(!requiredChecks.has(jobId), `job id collides with required check: ${jobId}`);
  }
  for (const match of jobsSection.matchAll(/^    name:\s*(.+)$/gmu)) {
    const jobName = (match[1] ?? "").trim();
    assert.ok(!requiredChecks.has(jobName), `job name collides with required check: ${jobName}`);
  }

  // Byte-for-byte identical keys and paths with typescript.yml and native-engine.yml.
  const expectedPnpmKey = readField(typescript, "pnpm-with-metadata");
  const expectedAptKey = readField(native, "native-apt-ubuntu-22\\.04");
  assert.deepEqual(
    readAllKeys(warm, "pnpm-with-metadata"),
    [expectedPnpmKey, expectedPnpmKey],
    "pnpm restore and save keys must match typescript.yml byte-for-byte",
  );
  assert.deepEqual(
    readAllKeys(warm, "native-apt-ubuntu-22\\.04"),
    [expectedAptKey, expectedAptKey],
    "native-apt restore and save keys must match native-engine.yml byte-for-byte",
  );
  assert.equal(
    readPathBlock(warm, expectedPnpmKey),
    readPathBlock(typescript, expectedPnpmKey),
    "pnpm cache paths must match typescript.yml byte-for-byte",
  );
  assert.equal(
    readPathBlock(warm, expectedAptKey),
    readPathBlock(native, expectedAptKey),
    "native-apt cache paths must match native-engine.yml byte-for-byte",
  );

  // Save steps run strictly on cache miss.
  const steps = warm.split("\n      - name: ");
  const saves = steps.filter((step) => step.includes("uses: actions/cache/save@"));
  assert.equal(saves.length, 2, "expected exactly 2 cache/save steps");
  for (const save of saves) {
    assert.match(save, /outputs\.cache-hit != 'true'/u, "cache save must run only on miss");
  }
  const restores = steps.filter((step) => step.includes("uses: actions/cache/restore@"));
  assert.equal(restores.length, 2, "expected exactly 2 cache/restore steps");
  for (const restore of restores) {
    assert.match(restore, /\n          lookup-only: true\b/u, "cache checks must use lookup-only");
  }

  // Apt digest producer must match native-engine.yml.
  const aptScript = (src: string): string =>
    /id: apt-packages\n        run: \|\n([\s\S]*?)\n      - name:/u.exec(src)?.[1] ?? "";
  assert.ok(aptScript(native) !== "", "native-engine.yml apt-packages script missing");
  assert.equal(
    aptScript(warm),
    aptScript(native),
    "apt-packages script must match native-engine.yml",
  );
}

const WARM = READ(".github/workflows/cache-warm.yml");
const TYPESCRIPT = READ(".github/workflows/typescript.yml");
const NATIVE = READ(".github/workflows/native-engine.yml");
const RULESET = READ(".github/rulesets/main-merge-queue.json");

test("cache-warm.yml matches typescript.yml and native-engine.yml cache contracts", () => {
  checkCacheWarm(WARM, TYPESCRIPT, NATIVE, RULESET);
});

test("cache-warm contract rejects drifted keys, extra caches, and check collisions", () => {
  assert.throws(
    () =>
      checkCacheWarm(
        WARM.replace(
          "hashFiles('engine/pnpm-lock.yaml', 'engine/package.json', '.nvmrc')",
          "hashFiles('engine/pnpm-lock.yaml')",
        ),
        TYPESCRIPT,
        NATIVE,
        RULESET,
      ),
    /pnpm restore and save keys/u,
  );
  assert.throws(
    () =>
      checkCacheWarm(
        WARM.replace("key: native-apt-ubuntu-22.04-", "key: native-apt-ubuntu-latest-"),
        TYPESCRIPT,
        NATIVE,
        RULESET,
      ),
    /native-apt restore and save keys/u,
  );
  assert.throws(
    () =>
      checkCacheWarm(
        `${WARM}\n          key: native-toolchain-ubuntu-22.04-X64-test\n`,
        TYPESCRIPT,
        NATIVE,
        RULESET,
      ),
    /native-toolchain/u,
  );
  assert.throws(
    () =>
      checkCacheWarm(
        WARM.replace("\n  warm:\n", "\n  typescript:\n"),
        TYPESCRIPT,
        NATIVE,
        RULESET,
      ),
    /job id collides/u,
  );
  assert.throws(
    () => checkCacheWarm(WARM, `${TYPESCRIPT}\n  push:\n    branches: [main]\n`, NATIVE, RULESET),
    /typescript\.yml must not trigger on push/u,
  );
  assert.throws(
    () =>
      checkCacheWarm(
        WARM.replace(
          "if: steps.pnpm-cache.outputs.cache-hit != 'true' && steps.pnpm-cache.outputs.cache-primary-key != ''",
          "if: always()",
        ),
        TYPESCRIPT,
        NATIVE,
        RULESET,
      ),
    /cache save must run only on miss/u,
  );
});
