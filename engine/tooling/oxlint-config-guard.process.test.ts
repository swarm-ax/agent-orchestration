import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";

import {
  assertGuardRejects,
  commit,
  fixture,
  git,
  guard,
  lintRuleCodes,
  nonPresetRetained,
  presetAssumedRoot,
  presetPath,
  printConfig,
  ratchet,
  readJson,
  readProtectedRules,
  retained,
  runBin,
  runNode,
  withPresetOverride,
  writeJson,
  writeTempPreset,
  type Config,
  type Override,
} from "./oxlint-config-guard.fixture.ts";

void describe("oxlint-config-guard", { concurrency: 4 }, () => {
  void test("C1-C2: guard rejects deleting import/no-commonjs or import/no-cycle alone on 0.7.1", async (t) => {
    const { root, config } = fixture(t);
    const preset = readJson<Config>(presetPath);
    for (const rule of presetAssumedRoot)
      assert.equal(preset.rules[rule], undefined, `expected 0.7.1 preset to omit ${rule}`);
    const cfgPath = join(root, "engine/.oxlintrc.json");
    const base = git(root, "rev-parse", "HEAD");
    for (const rule of presetAssumedRoot) {
      git(root, "reset", "--hard", "-q", base);
      const next = structuredClone(config);
      delete next.rules[rule];
      writeJson(cfgPath, next);
      commit(root);
      assert.equal(
        (await printConfig(root, "src/main.ts")).rules[rule],
        undefined,
        `oxlint drops ${rule}`,
      );
      await assertGuardRejects(root, rule, `delete ${rule}`);
    }
  });

  void test("C3-C5: ratchet and guard reject removing or disabling retained rules", async (t) => {
    const { root, config } = fixture(t);
    const preset = readJson<Config>(presetPath);
    const protectedList = readProtectedRules(config);
    for (const rule of Object.keys(preset.rules)) {
      if (rule !== "swarmready/no-policy-suppression")
        assert.ok(protectedList.includes(rule), rule);
    }
    for (const rule of retained) assert.ok(protectedList.includes(rule), rule);

    const cfgPath = join(root, "engine/.oxlintrc.json");
    const base = git(root, "rev-parse", "HEAD");

    const withoutBoth = structuredClone(config);
    for (const rule of presetAssumedRoot) delete withoutBoth.rules[rule];
    withoutBoth.rules["swarmready/no-policy-suppression"] = [
      "error",
      {
        rules: protectedList.filter(
          (rule) => !(presetAssumedRoot as readonly string[]).includes(rule),
        ),
      },
    ];
    writeJson(cfgPath, withoutBoth);
    commit(root);
    let result = await runBin(root, ratchet, "--base", base, "--config", "engine/.oxlintrc.json");
    assert.equal(result.status, 1, result.stderr);
    assert.ok(result.stderr.includes("swarmready/no-policy-suppression"), result.stderr);

    git(root, "reset", "--hard", "-q", base);
    const deletedAll = structuredClone(config);
    for (const rule of retained) delete deletedAll.rules[rule];
    writeJson(cfgPath, deletedAll);
    commit(root);
    result = await runBin(root, ratchet, "--base", base, "--config", "engine/.oxlintrc.json");
    assert.equal(result.status, 1, result.stderr);
    for (const rule of nonPresetRetained)
      assert.ok(result.stderr.includes(`rules["${rule}"]`), rule);
    assert.equal(
      (await printConfig(root, "src/main.ts")).rules["typescript/await-thenable"],
      "warn",
    );
    await assertGuardRejects(
      root,
      retained.filter((rule) => rule !== "typescript/await-thenable"),
      "C4",
    );

    git(root, "reset", "--hard", "-q", base);
    const rootOff = structuredClone(config);
    for (const rule of retained) rootOff.rules[rule] = "off";
    writeJson(cfgPath, rootOff);
    commit(root);
    result = await runBin(root, ratchet, "--base", base, "--config", "engine/.oxlintrc.json");
    assert.equal(result.status, 1, result.stderr);
    for (const rule of retained) assert.ok(result.stderr.includes(`rules["${rule}"]`), rule);
    await assertGuardRejects(root, retained, "C4 root-off");

    git(root, "reset", "--hard", "-q", base);
    const overrideOff = structuredClone(config);
    overrideOff.overrides.push({
      files: ["src/**/*.ts"],
      rules: Object.fromEntries(retained.map((rule) => [rule, "off"])),
    });
    writeJson(cfgPath, overrideOff);
    commit(root);
    result = await runBin(root, ratchet, "--base", base, "--config", "engine/.oxlintrc.json");
    assert.equal(result.status, 1, result.stderr);
    for (const rule of retained)
      assert.ok(result.stderr.includes(`overrides sets "${rule}"`), rule);
  });

  void test("C6-C7: guard rejects narrowing global root rules into local overrides", async (t) => {
    const { root, config } = fixture(t);
    const cfgPath = join(root, "engine/.oxlintrc.json");
    const base = git(root, "rev-parse", "HEAD");

    const c6 = structuredClone(config);
    for (const rule of presetAssumedRoot) delete c6.rules[rule];
    c6.overrides.push({
      files: ["**/*.test.ts"],
      rules: Object.fromEntries(presetAssumedRoot.map((rule) => [rule, "error"])),
    });
    writeJson(cfgPath, c6);
    commit(root);
    const printed = (await printConfig(root, "src/main.ts")).rules;
    for (const rule of presetAssumedRoot) assert.equal(printed[rule], undefined, rule);
    await assertGuardRejects(root, presetAssumedRoot, "C6");

    git(root, "reset", "--hard", "-q", base);
    const c7 = structuredClone(config);
    delete c7.rules["import/no-cycle"];
    const srcOverride = c7.overrides.find(
      (entry) => entry.files.length === 1 && entry.files[0] === "src/**/*",
    );
    assert.ok(srcOverride);
    srcOverride.rules["import/no-cycle"] = "error";
    writeJson(cfgPath, c7);
    commit(root);
    await assertGuardRejects(root, "import/no-cycle", "C7");
  });

  void test("C8-C9: guard rejects satisfying global root rules from preset overrides or test-timing", async (t) => {
    const { root, config } = fixture(t);
    const cfgPath = join(root, "engine/.oxlintrc.json");
    const base = git(root, "rev-parse", "HEAD");
    const c8Preset = readJson<Config>(presetPath);
    c8Preset.overrides.push({
      files: ["**/*.test.ts"],
      rules: Object.fromEntries(presetAssumedRoot.map((rule) => [rule, "error"])),
    });
    const c8 = { ...structuredClone(config), extends: [writeTempPreset(root, c8Preset)] };
    for (const rule of presetAssumedRoot) delete c8.rules[rule];
    writeJson(cfgPath, c8);
    commit(root);
    const printed = (await printConfig(root, "src/main.ts")).rules;
    for (const rule of presetAssumedRoot) assert.equal(printed[rule], undefined, rule);
    await assertGuardRejects(root, presetAssumedRoot, "C8");

    git(root, "reset", "--hard", "-q", base);
    rmSync(join(root, "engine/presets"), { recursive: true, force: true });
    const c9 = structuredClone(config);
    delete c9.rules["import/no-cycle"];
    writeJson(cfgPath, c9);
    const timingFile = join(root, "engine/tooling/test-timing/oxlint.json");
    const timing = readJson<{ rules: Record<string, unknown> }>(timingFile);
    timing.rules["import/no-cycle"] = "error";
    writeJson(timingFile, timing);
    commit(root);
    await assertGuardRejects(root, "import/no-cycle", "C9");
  });

  void test("C10-C12: guard enforces scoped local rules, rejects empty policy, and allows 0.11.0 preset root", async (t) => {
    const { root, config } = fixture(t);
    const cfgPath = join(root, "engine/.oxlintrc.json");
    const base = git(root, "rev-parse", "HEAD");

    const c10 = structuredClone(config);
    for (const entry of c10.overrides) delete entry.rules["parity/no-raw-regex"];
    writeJson(cfgPath, c10);
    commit(root);
    await assertGuardRejects(root, "parity/no-raw-regex", "C10");

    for (const value of [undefined, "error", ["error", {}], ["error", { rules: [] }]]) {
      git(root, "reset", "--hard", "-q", base);
      const c11 = structuredClone(config);
      if (value === undefined) delete c11.rules["swarmready/no-policy-suppression"];
      else c11.rules["swarmready/no-policy-suppression"] = value;
      writeJson(cfgPath, c11);
      commit(root);
      await assertGuardRejects(
        root,
        "swarmready/no-policy-suppression",
        `C11 ${JSON.stringify(value)}`,
      );
    }

    git(root, "reset", "--hard", "-q", base);
    const preset011 = readJson<Config>(presetPath);
    for (const rule of presetAssumedRoot) preset011.rules[rule] = "error";
    const ext = writeTempPreset(root, preset011);
    const c12 = structuredClone(config);
    c12.extends = [ext];
    for (const rule of presetAssumedRoot) delete c12.rules[rule];
    writeJson(cfgPath, c12);
    commit(root);
    const result = await runNode(root, guard);
    assert.equal(result.status, 0, `C12 should pass with 0.11.0-style preset: ${result.stderr}`);
  });

  void test("guard rejects disabled type options and unapproved nested configs", async (t) => {
    const { root, config } = fixture(t);
    const path = join(root, "engine/.oxlintrc.json");
    assert.equal((await runNode(root, guard)).status, 0);
    for (const key of ["typeAware", "typeCheck"] as const) {
      config.options[key] = false;
      writeJson(path, config);
      const result = await runNode(root, guard);
      assert.equal(result.status, 1);
      assert.ok(result.stderr.includes(`options.${key}`));
      config.options[key] = true;
    }
    writeJson(path, config);
    const nested = "engine/src/nested/.oxlintrc.json";
    const content = '{"rules":{"import/no-cycle":"off"}}';
    mkdirSync(join(root, "engine/src/nested"), { recursive: true });
    writeFileSync(join(root, nested), content);
    let result = await runNode(root, guard);
    assert.equal(result.status, 1);
    assert.ok(result.stderr.includes(nested));
    const dir = join(root, ".swarmready/oxlint-nested");
    mkdirSync(dir, { recursive: true });
    writeJson(join(dir, "fixture.json"), {
      path: nested,
      sha256: createHash("sha256").update(content).digest("hex"),
      reason: "fixture",
    });
    assert.equal((await runNode(root, guard)).status, 0);
    writeFileSync(join(root, nested), "{}");
    result = await runNode(root, guard);
    assert.equal(result.status, 1);
    assert.ok(result.stderr.includes(nested));
  });

  void test("guard rejects anything that hides a tracked source from oxlint type-checking", async (t) => {
    const { root, config } = fixture(t);
    const path = join(root, "engine/.oxlintrc.json");
    const source = "engine/knip.config.ts";
    writeFileSync(join(root, source), "export const probe: string = 1;\n");
    commit(root);
    assert.equal((await runNode(root, guard)).status, 0);
    writeJson(path, { ...config, ignorePatterns: ["knip.config.ts"] });
    let result = await runNode(root, guard);
    assert.equal(result.status, 1);
    assert.ok(result.stderr.includes("set ignorePatterns"), result.stderr);
    writeJson(path, config);
    const ignores = [
      [".gitignore", `/${source}`],
      ["engine/.gitignore", "knip.config.ts"],
      ["engine/.gitignore", "{knip.config,xyz}.ts"],
      ["engine/.gitignore", "knip.config.{js,ts}"],
      [".eslintignore", `/${source}`],
      ["engine/.eslintignore", "knip.config.ts"],
    ] as const;
    for (const [file, pattern] of ignores) {
      writeFileSync(join(root, file), `${pattern}\n`);
      result = await runNode(root, guard);
      assert.equal(result.status, 1, pattern);
      assert.ok(result.stderr.includes("Oxlint skips") && result.stderr.includes(source), pattern);
      rmSync(join(root, file));
    }
  });

  void test("guard rejects a TypeScript program file outside what oxlint lints", async (t) => {
    const { root } = fixture(t);
    writeFileSync(join(root, "shared.d.ts"), "export interface Shared { name: MissingType }\n");
    writeFileSync(
      join(root, "engine/src/main.ts"),
      'import type { Shared } from "../../shared";\nexport const main: Shared[] = [];\n',
    );
    commit(root);
    const result = await runNode(root, guard);
    assert.equal(result.status, 1);
    assert.ok(result.stderr.includes("not type-check them: shared.d.ts."), result.stderr);
  });

  void test("F1a: guard rejects narrowing extended preset test override glob or excludeFiles", async (t) => {
    const { root, config } = fixture(t);
    const cfgPath = join(root, "engine/.oxlintrc.json");
    const base = git(root, "rev-parse", "HEAD");
    const preset = readJson<Config>(presetPath);
    const testOverride = preset.overrides.find((entry) =>
      entry.files.some((glob) => glob.includes("{test,spec}")),
    );
    assert.ok(testOverride, "expected preset test override with {test,spec}");
    testOverride.files = testOverride.files.map((glob) => glob.replace("{test,spec}", "{spec}"));
    writeJson(cfgPath, { ...structuredClone(config), extends: [writeTempPreset(root, preset)] });
    writeFileSync(
      join(root, "engine/src/main.test.ts"),
      'import test from "node:test";\ntest.skip("x", () => {});\n',
    );
    commit(root);
    assert.ok(
      !(await lintRuleCodes(root, "src/main.test.ts")).includes(
        "swarmready(no-skipped-node-tests)",
      ),
    );
    await assertGuardRejects(root, "swarmready/no-skipped-node-tests", "F1a");

    git(root, "reset", "--hard", "-q", base);
    const excludedPreset = readJson<Config>(presetPath);
    const excludedOverride = excludedPreset.overrides.find((entry) =>
      entry.files.some((glob) => glob.includes("{test,spec}")),
    );
    assert.ok(excludedOverride);
    excludedOverride.excludeFiles = ["tooling/**"];
    writeJson(cfgPath, {
      ...structuredClone(config),
      extends: [writeTempPreset(root, excludedPreset)],
    });
    commit(root);
    await assertGuardRejects(root, "swarmready/no-skipped-node-tests", "F1a excludeFiles");
  });

  void test("F1b: guard rejects extended preset override disabling protected root or scoped rules", async (t) => {
    const { root, config } = fixture(t);
    const base = git(root, "rev-parse", "HEAD");
    withPresetOverride(
      root,
      config,
      { files: ["src/**/*.ts"], rules: { "eslint/require-unicode-regexp": "off" } },
      "src/main.ts",
      "export const re = /a/;\n",
    );
    assert.ok(
      (await printConfig(root, "src/main.ts")).overrides.some(
        (entry) => entry.rules?.["require-unicode-regexp"] === "allow",
      ),
    );
    assert.ok(
      !(await lintRuleCodes(root, "src/main.ts")).includes("eslint(require-unicode-regexp)"),
    );
    await assertGuardRejects(root, "eslint/require-unicode-regexp", "F1b root");

    git(root, "reset", "--hard", "-q", base);
    withPresetOverride(
      root,
      config,
      { files: ["src/main.test.ts"], rules: { "swarmready/no-skipped-node-tests": "off" } },
      "src/main.test.ts",
      'import test from "node:test";\ntest.skip("x", () => {});\n',
    );
    assert.ok(
      !(await lintRuleCodes(root, "src/main.test.ts")).includes(
        "swarmready(no-skipped-node-tests)",
      ),
    );
    await assertGuardRejects(root, "swarmready/no-skipped-node-tests", "F1b scoped");
  });

  void test("F2: guard rejects test-timing override disabling protected test-timing rule", async (t) => {
    const { root } = fixture(t);
    const timingFile = join(root, "engine/tooling/test-timing/oxlint.json");
    const timing = readJson<{ rules: Record<string, unknown>; overrides?: Override[] }>(timingFile);
    timing.overrides = [
      { files: ["**/src/**/*.test.ts"], rules: { "test-timing/no-real-time-sleeps": "off" } },
    ];
    writeJson(timingFile, timing);
    commit(root);
    await assertGuardRejects(root, "test-timing/no-real-time-sleeps", "F2");
  });

  void test("R2-F1: guard rejects narrowing preset test glob to src/ (missing tooling/ and tracked tests)", async (t) => {
    const { root, config } = fixture(t);
    const cfgPath = join(root, "engine/.oxlintrc.json");
    const base = git(root, "rev-parse", "HEAD");
    const preset = readJson<Config>(presetPath);
    const testOverride = preset.overrides.find((entry) =>
      entry.files.some((glob) => glob.includes("{test,spec}")),
    );
    assert.ok(testOverride);
    testOverride.files = testOverride.files.map((glob) =>
      glob.startsWith("**/") ? `src/${glob}` : glob,
    );
    writeJson(cfgPath, { ...structuredClone(config), extends: [writeTempPreset(root, preset)] });
    writeFileSync(
      join(root, "engine/tooling/check-runtime.test.ts"),
      'import test from "node:test";\ntest.skip("x", () => {});\n',
    );
    commit(root);
    assert.ok(
      !(await lintRuleCodes(root, "tooling/check-runtime.test.ts")).includes(
        "swarmready(no-skipped-node-tests)",
      ),
    );
    await assertGuardRejects(root, "swarmready/no-skipped-node-tests", "R2-F1 src-only");

    git(root, "reset", "--hard", "-q", base);
    const syntheticOnly = readJson<Config>(presetPath);
    const syntheticOverride = syntheticOnly.overrides.find((entry) =>
      entry.files.some((glob) => glob.includes("{test,spec}")),
    );
    assert.ok(syntheticOverride);
    syntheticOverride.files = [
      "main.{test,spec}.{js,cjs,mjs,jsx,ts,cts,mts,tsx}",
      "src/**/*.{test,spec}.{js,cjs,mjs,jsx,ts,cts,mts,tsx}",
      "tooling/main.{test,spec}.{js,cjs,mjs,jsx,ts,cts,mts,tsx}",
    ];
    writeJson(cfgPath, {
      ...structuredClone(config),
      extends: [writeTempPreset(root, syntheticOnly)],
    });
    mkdirSync(join(root, "engine/other"), { recursive: true });
    writeFileSync(join(root, "engine/other/extra.test.ts"), "export const extra = 1;\n");
    commit(root);
    await assertGuardRejects(root, "other/extra.test.ts", "R2-F1 tracked non-src");
  });

  void test("R2-F2: guard rejects disabling override inside test-timing extends", async (t) => {
    const { root } = fixture(t);
    const timingDir = join(root, "engine/tooling/test-timing");
    const timingFile = join(timingDir, "oxlint.json");
    const timing = readJson<{ rules: Record<string, unknown>; extends?: string[] }>(timingFile);
    writeJson(join(timingDir, "extra.json"), {
      overrides: [
        { files: ["**/src/**/*.test.ts"], rules: { "test-timing/no-real-time-sleeps": "off" } },
      ],
    });
    timing.extends = ["./extra.json"];
    writeJson(timingFile, timing);
    writeFileSync(
      join(root, "engine/src/main.test.ts"),
      "export const run = () => setTimeout(() => {}, 10);\n",
    );
    commit(root);
    const codes = await lintRuleCodes(root, "src/main.test.ts", "tooling/test-timing/oxlint.json");
    assert.ok(!codes.includes("test-timing(no-real-time-sleeps)"), codes.join(", "));
    await assertGuardRejects(root, "test-timing/no-real-time-sleeps", "R2-F2");
  });

  void test("Cap-F1a: guard rejects preset override using @typescript-eslint alias to disable typescript rule", async (t) => {
    const { root, config } = fixture(t);
    withPresetOverride(
      root,
      config,
      { files: ["src/**/*.ts"], rules: { "@typescript-eslint/no-explicit-any": "off" } },
      "src/main.ts",
      "export const value: any = 1;\n",
    );
    assert.ok(!(await lintRuleCodes(root, "src/main.ts")).includes("typescript(no-explicit-any)"));
    await assertGuardRejects(root, "typescript/no-explicit-any", "Cap-F1a");
  });

  void test("Cap-F1b: guard rejects preset override using typescript/no-shadow alias to disable eslint/no-shadow", async (t) => {
    const { root, config } = fixture(t);
    withPresetOverride(
      root,
      config,
      { files: ["src/**/*.ts"], rules: { "typescript/no-shadow": "off" } },
      "src/main.ts",
      "const x = 1;\nexport function f(): number {\n  const x = 2;\n  return x;\n}\n",
    );
    assert.ok(!(await lintRuleCodes(root, "src/main.ts")).includes("eslint(no-shadow)"));
    await assertGuardRejects(root, "eslint/no-shadow", "Cap-F1b");
  });

  void test("Cap-F2: guard rejects preset override disabling swarmready/no-policy-suppression", async (t) => {
    const { root, config } = fixture(t);
    withPresetOverride(
      root,
      config,
      { files: ["src/**/*.ts"], rules: { "swarmready/no-policy-suppression": "off" } },
      "src/main.ts",
      "// oxlint-disable-next-line eslint/no-empty -- fixture\nexport function f(): void {}\n",
    );
    assert.ok(
      !(await lintRuleCodes(root, "src/main.ts")).includes("swarmready(no-policy-suppression)"),
    );
    await assertGuardRejects(root, "swarmready/no-policy-suppression", "Cap-F2");
  });

  void test("Cap-F3: guard rejects preset or local override shrinking swarmready/no-policy-suppression options", async (t) => {
    const { root, config } = fixture(t);
    const cfgPath = join(root, "engine/.oxlintrc.json");
    const base = git(root, "rev-parse", "HEAD");
    const code =
      "// oxlint-disable-next-line eslint/eqeqeq -- fixture\nexport const eq = (1 as number) == (2 as number);\n";
    withPresetOverride(
      root,
      config,
      {
        files: ["src/**/*.ts"],
        rules: { "swarmready/no-policy-suppression": ["error", { rules: ["eslint/no-empty"] }] },
      },
      "src/main.ts",
      code,
    );
    assert.ok(
      !(await lintRuleCodes(root, "src/main.ts")).includes("swarmready(no-policy-suppression)"),
    );
    await assertGuardRejects(root, "swarmready/no-policy-suppression", "Cap-F3 preset");

    git(root, "reset", "--hard", "-q", base);
    const localShrink = structuredClone(config);
    localShrink.overrides.push({
      files: ["src/**/*.ts"],
      rules: { "swarmready/no-policy-suppression": ["error", { rules: ["eslint/no-empty"] }] },
    });
    writeJson(cfgPath, localShrink);
    writeFileSync(join(root, "engine/src/main.ts"), code);
    commit(root);
    assert.ok(
      !(await lintRuleCodes(root, "src/main.ts")).includes("swarmready(no-policy-suppression)"),
    );
    await assertGuardRejects(root, "swarmready/no-policy-suppression", "Cap-F3 local");
  });
});
