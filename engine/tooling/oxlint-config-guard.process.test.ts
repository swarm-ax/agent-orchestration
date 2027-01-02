import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const engine = join(import.meta.dirname, "..");
const guard = join(engine, "tooling/oxlint-config-guard.ts");
const ratchet = join(
  engine,
  "node_modules/@swarm-ax/swarmready-tools/bin/swarmready-config-ratchet",
);
const oxlintBin = join(engine, "node_modules/oxlint/bin/oxlint");
const presetPath = join(engine, "node_modules/@swarm-ax/swarmready/presets/node-cli.json");
const timingPath = join(engine, "tooling/test-timing/oxlint.json");
const presetAssumedRoot = ["import/no-commonjs", "import/no-cycle"] as const;
const retained = [
  "eslint/eqeqeq",
  "eslint/no-shadow",
  "eslint/no-warning-comments",
  "eslint/require-unicode-regexp",
  "import/no-commonjs",
  "import/no-cycle",
  "import/no-duplicates",
  "import/no-mutable-exports",
  "typescript/await-thenable",
  "typescript/ban-ts-comment",
  "typescript/consistent-type-exports",
  "typescript/no-deprecated",
  "typescript/no-import-type-side-effects",
  "typescript/no-misused-promises",
  "typescript/no-unnecessary-type-assertion",
  "typescript/only-throw-error",
  "typescript/prefer-promise-reject-errors",
  "typescript/require-await",
  "typescript/switch-exhaustiveness-check",
  "unicorn/prefer-node-protocol",
  "unicorn/prefer-string-replace-all",
];
const nonPresetRetained = retained.filter(
  (rule) => !(presetAssumedRoot as readonly string[]).includes(rule),
);

type Override = { files: string[]; rules: Record<string, unknown> };
type Config = {
  options: { typeAware: boolean; typeCheck: boolean };
  rules: Record<string, unknown> & {
    "swarmready/no-policy-suppression"?: unknown;
  };
  overrides: Override[];
  extends?: string[];
  jsPlugins?: string[];
};

function git(root: string, ...args: string[]): string {
  const result = spawnSync("git", ["-C", root, ...args], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}
function commit(root: string): void {
  git(root, "add", ".");
  git(
    root,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "-qm",
    "fixture",
  );
}
function runNode(root: string, script: string, ...args: string[]) {
  return spawnSync(process.execPath, [script, ...args], {
    cwd: join(root, "engine"),
    encoding: "utf8",
  });
}
function runBin(root: string, bin: string, ...args: string[]) {
  return spawnSync(bin, args, {
    cwd: join(root, "engine"),
    encoding: "utf8",
  });
}
function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, "utf8")) as T;
}
function writeJson(path: string, value: unknown): void {
  writeFileSync(path, JSON.stringify(value));
}
function printConfig(
  root: string,
  file: string,
): {
  rules: Record<string, unknown>;
  overrides: { files?: string[]; rules?: Record<string, unknown> }[];
} {
  const result = runNode(root, oxlintBin, "--print-config", file);
  assert.equal(result.status, 0, result.stderr);
  const parsed = JSON.parse(result.stdout) as {
    rules?: Record<string, unknown>;
    overrides?: { files?: string[]; rules?: Record<string, unknown> }[];
  };
  return { rules: parsed.rules ?? {}, overrides: parsed.overrides ?? [] };
}
function lintRuleCodes(root: string, file: string): string[] {
  const result = runNode(root, oxlintBin, "-f", "json", file);
  const parsed = JSON.parse(result.stdout) as { diagnostics?: { code?: string }[] };
  return (parsed.diagnostics ?? []).map((entry) => entry.code ?? "");
}
function readProtectedRules(config: Config): string[] {
  const entry = config.rules["swarmready/no-policy-suppression"] as [string, { rules: string[] }];
  return entry[1].rules;
}
function fixture(t: import("node:test").TestContext): { root: string; config: Config } {
  const root = mkdtempSync(join(tmpdir(), "ao-oxlint-guard-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "engine/tooling/test-timing"), { recursive: true });
  git(root, "init", "-q");
  writeFileSync(
    join(root, ".git/info/exclude"),
    "node_modules\ntooling/regex-rule.ts\ntooling/prototype-rule.ts\n",
  );
  symlinkSync(join(engine, "node_modules"), join(root, "engine/node_modules"), "dir");
  for (const name of ["regex-rule.ts", "prototype-rule.ts"])
    symlinkSync(join(engine, "tooling", name), join(root, "engine/tooling", name));
  copyFileSync(timingPath, join(root, "engine/tooling/test-timing/oxlint.json"));
  const config = readJson<Config>(join(engine, ".oxlintrc.json"));
  writeJson(join(root, "engine/.oxlintrc.json"), config);
  writeFileSync(join(root, "engine/tsconfig.json"), '{"include":["*.ts","src/**/*.ts"]}');
  mkdirSync(join(root, "engine/src"));
  writeFileSync(join(root, "engine/src/main.ts"), "export const main = 1;\n");
  commit(root);
  return { root, config };
}
function writeTempPreset(root: string, preset: Config): string {
  mkdirSync(join(root, "engine/presets"), { recursive: true });
  const file = join(root, "engine/presets/node-cli.json");
  writeJson(file, {
    ...preset,
    jsPlugins: ["../node_modules/@swarm-ax/swarmready/dist/index.js"],
  });
  return "./presets/node-cli.json";
}

void test("C1-C2: guard rejects deleting import/no-commonjs or import/no-cycle alone on 0.7.1", (t) => {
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
    const printed = printConfig(root, "src/main.ts").rules;
    assert.equal(printed[rule], undefined, `oxlint should drop ${rule}`);
    const result = runNode(root, guard);
    assert.equal(result.status, 1, `guard should reject deleting ${rule}`);
    assert.ok(result.stderr.includes(rule), `expected stderr to name ${rule}: ${result.stderr}`);
  }
});

void test("C3-C5: ratchet and guard reject removing or disabling retained rules", (t) => {
  const { root, config } = fixture(t);
  const preset = readJson<Config>(presetPath);
  const protectedList = readProtectedRules(config);
  for (const rule of Object.keys(preset.rules)) {
    if (rule !== "swarmready/no-policy-suppression") assert.ok(protectedList.includes(rule), rule);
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
  let result = runBin(root, ratchet, "--base", base, "--config", "engine/.oxlintrc.json");
  assert.equal(result.status, 1, result.stderr);
  assert.ok(result.stderr.includes("swarmready/no-policy-suppression"), result.stderr);

  git(root, "reset", "--hard", "-q", base);
  const deletedAll = structuredClone(config);
  for (const rule of retained) delete deletedAll.rules[rule];
  writeJson(cfgPath, deletedAll);
  commit(root);
  result = runBin(root, ratchet, "--base", base, "--config", "engine/.oxlintrc.json");
  assert.equal(result.status, 1, result.stderr);
  for (const rule of nonPresetRetained) assert.ok(result.stderr.includes(`rules["${rule}"]`), rule);
  result = runNode(root, guard);
  assert.equal(result.status, 1, result.stderr);
  for (const rule of retained)
    assert.ok(result.stderr.includes(rule), `guard should name ${rule}: ${result.stderr}`);

  git(root, "reset", "--hard", "-q", base);
  const rootOff = structuredClone(config);
  for (const rule of retained) rootOff.rules[rule] = "off";
  writeJson(cfgPath, rootOff);
  commit(root);
  result = runBin(root, ratchet, "--base", base, "--config", "engine/.oxlintrc.json");
  assert.equal(result.status, 1, result.stderr);
  for (const rule of retained) assert.ok(result.stderr.includes(`rules["${rule}"]`), rule);

  git(root, "reset", "--hard", "-q", base);
  const overrideOff = structuredClone(config);
  overrideOff.overrides.push({
    files: ["src/**/*.ts"],
    rules: Object.fromEntries(retained.map((rule) => [rule, "off"])),
  });
  writeJson(cfgPath, overrideOff);
  commit(root);
  result = runBin(root, ratchet, "--base", base, "--config", "engine/.oxlintrc.json");
  assert.equal(result.status, 1, result.stderr);
  for (const rule of retained) assert.ok(result.stderr.includes(`overrides sets "${rule}"`), rule);
});

void test("C6-C7: guard rejects narrowing global root rules into local overrides", (t) => {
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
  const printed = printConfig(root, "src/main.ts").rules;
  for (const rule of presetAssumedRoot)
    assert.equal(printed[rule], undefined, `oxlint should drop ${rule}`);
  let result = runNode(root, guard);
  assert.equal(result.status, 1, result.stderr);
  for (const rule of presetAssumedRoot)
    assert.ok(result.stderr.includes(rule), `C6 expected ${rule}: ${result.stderr}`);

  git(root, "reset", "--hard", "-q", base);
  const c7 = structuredClone(config);
  delete c7.rules["import/no-cycle"];
  const srcOverride = c7.overrides.find(
    (entry) => entry.files.length === 1 && entry.files[0] === "src/**/*",
  );
  assert.ok(srcOverride, "expected existing src/**/* override");
  srcOverride.rules["import/no-cycle"] = "error";
  writeJson(cfgPath, c7);
  commit(root);
  result = runNode(root, guard);
  assert.equal(result.status, 1, result.stderr);
  assert.ok(
    result.stderr.includes("import/no-cycle"),
    `C7 expected import/no-cycle: ${result.stderr}`,
  );
});

void test("C8-C9: guard rejects satisfying global root rules from preset overrides or test-timing", (t) => {
  const { root, config } = fixture(t);
  const cfgPath = join(root, "engine/.oxlintrc.json");
  const base = git(root, "rev-parse", "HEAD");
  const basePreset = readJson<Config>(presetPath);

  const c8Preset = structuredClone(basePreset);
  c8Preset.overrides.push({
    files: ["**/*.test.ts"],
    rules: Object.fromEntries(presetAssumedRoot.map((rule) => [rule, "error"])),
  });
  const ext = writeTempPreset(root, c8Preset);
  const c8 = structuredClone(config);
  c8.extends = [ext];
  for (const rule of presetAssumedRoot) delete c8.rules[rule];
  writeJson(cfgPath, c8);
  commit(root);
  const printed = printConfig(root, "src/main.ts").rules;
  for (const rule of presetAssumedRoot)
    assert.equal(printed[rule], undefined, `oxlint should drop ${rule}`);
  let result = runNode(root, guard);
  assert.equal(result.status, 1, result.stderr);
  for (const rule of presetAssumedRoot)
    assert.ok(result.stderr.includes(rule), `C8 expected ${rule}: ${result.stderr}`);

  git(root, "reset", "--hard", "-q", base);
  rmSync(join(root, "engine/presets"), { recursive: true, force: true });
  const c9 = structuredClone(config);
  delete c9.rules["import/no-cycle"];
  writeJson(cfgPath, c9);
  const timing = readJson<{ rules: Record<string, unknown> }>(
    join(root, "engine/tooling/test-timing/oxlint.json"),
  );
  timing.rules["import/no-cycle"] = "error";
  writeJson(join(root, "engine/tooling/test-timing/oxlint.json"), timing);
  commit(root);
  result = runNode(root, guard);
  assert.equal(result.status, 1, result.stderr);
  assert.ok(
    result.stderr.includes("import/no-cycle"),
    `C9 expected import/no-cycle: ${result.stderr}`,
  );
});

void test("C10-C12: guard enforces scoped local rules, rejects empty policy, and allows 0.11.0 preset root", (t) => {
  const { root, config } = fixture(t);
  const cfgPath = join(root, "engine/.oxlintrc.json");
  const base = git(root, "rev-parse", "HEAD");

  const c10 = structuredClone(config);
  for (const entry of c10.overrides) delete entry.rules["parity/no-raw-regex"];
  writeJson(cfgPath, c10);
  commit(root);
  let result = runNode(root, guard);
  assert.equal(result.status, 1, result.stderr);
  assert.ok(
    result.stderr.includes("parity/no-raw-regex"),
    `C10 expected parity/no-raw-regex: ${result.stderr}`,
  );

  for (const value of [undefined, "error", ["error", {}], ["error", { rules: [] }]]) {
    git(root, "reset", "--hard", "-q", base);
    const c11 = structuredClone(config);
    if (value === undefined) delete c11.rules["swarmready/no-policy-suppression"];
    else c11.rules["swarmready/no-policy-suppression"] = value;
    writeJson(cfgPath, c11);
    commit(root);
    result = runNode(root, guard);
    assert.equal(result.status, 1, `C11 should reject ${JSON.stringify(value)}: ${result.stderr}`);
    assert.ok(
      result.stderr.includes("swarmready/no-policy-suppression"),
      `C11 expected rule name: ${result.stderr}`,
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
  result = runNode(root, guard);
  assert.equal(result.status, 0, `C12 should pass with 0.11.0-style preset: ${result.stderr}`);
});

void test("guard rejects disabled type options and unapproved nested configs", (t) => {
  const { root, config } = fixture(t);
  const path = join(root, "engine/.oxlintrc.json");
  assert.equal(runNode(root, guard).status, 0);
  for (const key of ["typeAware", "typeCheck"] as const) {
    config.options[key] = false;
    writeJson(path, config);
    const result = runNode(root, guard);
    assert.equal(result.status, 1);
    assert.ok(result.stderr.includes(`options.${key}`));
    config.options[key] = true;
  }
  writeJson(path, config);
  const nested = "engine/src/nested/.oxlintrc.json";
  const content = '{"rules":{"import/no-cycle":"off"}}';
  mkdirSync(join(root, "engine/src/nested"), { recursive: true });
  writeFileSync(join(root, nested), content);
  let result = runNode(root, guard);
  assert.equal(result.status, 1);
  assert.ok(result.stderr.includes(nested));
  const dir = join(root, ".swarmready/oxlint-nested");
  mkdirSync(dir, { recursive: true });
  const fragment = {
    path: nested,
    sha256: createHash("sha256").update(content).digest("hex"),
    reason: "fixture",
  };
  writeJson(join(dir, "fixture.json"), fragment);
  assert.equal(runNode(root, guard).status, 0);
  writeFileSync(join(root, nested), "{}");
  result = runNode(root, guard);
  assert.equal(result.status, 1);
  assert.ok(result.stderr.includes(nested));
});

void test("guard rejects anything that hides a tracked source from oxlint type-checking", (t) => {
  const { root, config } = fixture(t);
  const path = join(root, "engine/.oxlintrc.json");
  const source = "engine/knip.config.ts";
  writeFileSync(join(root, source), "export const probe: string = 1;\n");
  commit(root);
  assert.equal(runNode(root, guard).status, 0);
  writeJson(path, { ...config, ignorePatterns: ["knip.config.ts"] });
  let result = runNode(root, guard);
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
    result = runNode(root, guard);
    assert.equal(result.status, 1, pattern);
    assert.ok(result.stderr.includes("Oxlint skips") && result.stderr.includes(source), pattern);
    rmSync(join(root, file));
  }
});

void test("guard rejects a TypeScript program file outside what oxlint lints", (t) => {
  const { root } = fixture(t);
  writeFileSync(join(root, "shared.d.ts"), "export interface Shared { name: MissingType }\n");
  writeFileSync(
    join(root, "engine/src/main.ts"),
    'import type { Shared } from "../../shared";\nexport const main: Shared[] = [];\n',
  );
  commit(root);
  const result = runNode(root, guard);
  assert.equal(result.status, 1);
  assert.ok(result.stderr.includes("not type-check them: shared.d.ts."), result.stderr);
});

void test("F1a: guard rejects narrowing extended preset test override glob", (t) => {
  const { root, config } = fixture(t);
  const preset = readJson<Config>(presetPath);
  const testOverride = preset.overrides.find((entry) =>
    entry.files.some((glob) => glob.includes("{test,spec}")),
  );
  assert.ok(testOverride, "expected preset test override with {test,spec}");
  testOverride.files = testOverride.files.map((glob) => glob.replace("{test,spec}", "{spec}"));
  const next = structuredClone(config);
  next.extends = [writeTempPreset(root, preset)];
  writeJson(join(root, "engine/.oxlintrc.json"), next);
  writeFileSync(
    join(root, "engine/src/main.test.ts"),
    'import test from "node:test";\ntest.skip("x", () => {});\n',
  );
  commit(root);
  const printed = printConfig(root, "src/main.test.ts");
  assert.ok(
    !printed.overrides.some(
      (entry) =>
        entry.rules?.["swarmready/no-skipped-node-tests"] === "deny" &&
        (entry.files ?? []).some((glob) => glob.includes("{test,spec}")),
    ),
    "oxlint --print-config should narrow swarmready/no-skipped-node-tests override",
  );
  const codes = lintRuleCodes(root, "src/main.test.ts");
  assert.ok(
    !codes.includes("swarmready(no-skipped-node-tests)"),
    `oxlint should miss skipped test after narrowing: ${codes.join(", ")}`,
  );
  const result = runNode(root, guard);
  assert.equal(result.status, 1, `guard should reject narrowed preset glob: ${result.stderr}`);
  assert.ok(
    result.stderr.includes("swarmready/no-skipped-node-tests"),
    `F1a expected swarmready/no-skipped-node-tests: ${result.stderr}`,
  );
});

void test("F1b: guard rejects extended preset override disabling protected root or scoped rules", (t) => {
  const { root, config } = fixture(t);
  const cfgPath = join(root, "engine/.oxlintrc.json");
  const base = git(root, "rev-parse", "HEAD");
  const basePreset = readJson<Config>(presetPath);

  const presetRootOff = structuredClone(basePreset);
  presetRootOff.overrides.push({
    files: ["src/**/*.ts"],
    rules: { "eslint/require-unicode-regexp": "off" },
  });
  const nextRootOff = structuredClone(config);
  nextRootOff.extends = [writeTempPreset(root, presetRootOff)];
  writeJson(cfgPath, nextRootOff);
  writeFileSync(join(root, "engine/src/main.ts"), "export const re = /a/;\n");
  commit(root);
  const printedRoot = printConfig(root, "src/main.ts");
  assert.ok(
    printedRoot.overrides.some((entry) => entry.rules?.["require-unicode-regexp"] === "allow"),
    "oxlint --print-config should carry require-unicode-regexp override as allow",
  );
  const rootCodes = lintRuleCodes(root, "src/main.ts");
  assert.ok(
    !rootCodes.includes("eslint(require-unicode-regexp)"),
    `oxlint should miss missing /u flag: ${rootCodes.join(", ")}`,
  );
  let result = runNode(root, guard);
  assert.equal(
    result.status,
    1,
    `guard should reject preset root-rule off override: ${result.stderr}`,
  );
  assert.ok(
    result.stderr.includes("eslint/require-unicode-regexp"),
    `F1b expected eslint/require-unicode-regexp: ${result.stderr}`,
  );

  git(root, "reset", "--hard", "-q", base);
  const presetScopedOff = structuredClone(basePreset);
  presetScopedOff.overrides.push({
    files: ["src/main.test.ts"],
    rules: { "swarmready/no-skipped-node-tests": "off" },
  });
  const nextScopedOff = structuredClone(config);
  nextScopedOff.extends = [writeTempPreset(root, presetScopedOff)];
  writeJson(cfgPath, nextScopedOff);
  writeFileSync(
    join(root, "engine/src/main.test.ts"),
    'import test from "node:test";\ntest.skip("x", () => {});\n',
  );
  commit(root);
  const scopedCodes = lintRuleCodes(root, "src/main.test.ts");
  assert.ok(
    !scopedCodes.includes("swarmready(no-skipped-node-tests)"),
    `oxlint should miss skipped test: ${scopedCodes.join(", ")}`,
  );
  result = runNode(root, guard);
  assert.equal(
    result.status,
    1,
    `guard should reject preset scoped-rule off override: ${result.stderr}`,
  );
  assert.ok(
    result.stderr.includes("swarmready/no-skipped-node-tests"),
    `F1b scoped expected swarmready/no-skipped-node-tests: ${result.stderr}`,
  );
});

void test("F2: guard rejects test-timing override disabling protected test-timing rule", (t) => {
  const { root } = fixture(t);
  const timingFile = join(root, "engine/tooling/test-timing/oxlint.json");
  const timing = readJson<{ rules: Record<string, unknown>; overrides?: Override[] }>(timingFile);
  timing.overrides = [
    {
      files: ["**/src/**/*.test.ts"],
      rules: { "test-timing/no-real-time-sleeps": "off" },
    },
  ];
  writeJson(timingFile, timing);
  commit(root);
  const result = runNode(root, guard);
  assert.equal(result.status, 1, `guard should reject test-timing off override: ${result.stderr}`);
  assert.ok(
    result.stderr.includes("test-timing/no-real-time-sleeps"),
    `F2 expected test-timing/no-real-time-sleeps: ${result.stderr}`,
  );
});
