import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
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

const engine = join(import.meta.dirname, "..");
export const guard = join(engine, "tooling/oxlint-config-guard.ts");
const ratchet = join(
  engine,
  "node_modules/@swarm-ax/swarmready-tools/bin/swarmready-config-ratchet",
);
const oxlintBin = join(engine, "node_modules/oxlint/bin/oxlint");
export const presetPath = join(engine, "node_modules/@swarm-ax/swarmready/presets/node-cli.json");
const timingPath = join(engine, "tooling/test-timing/oxlint.json");
export const presetAssumedRoot = ["import/no-commonjs", "import/no-cycle"] as const;
export const retained = [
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
export const nonPresetRetained = retained.filter(
  (rule) => !(presetAssumedRoot as readonly string[]).includes(rule),
);

export type Override = { files: string[]; excludeFiles?: string[]; rules: Record<string, unknown> };
export type Config = {
  options: { typeAware: boolean; typeCheck: boolean };
  categories?: Record<string, unknown>;
  rules: Record<string, unknown> & {
    "swarmready/no-policy-suppression"?: unknown;
  };
  overrides: Override[];
  extends?: string[];
  jsPlugins?: string[];
};
export type CmdResult = { status: number; stdout: string; stderr: string };

export function git(root: string, ...args: string[]): string {
  const result = spawnSync("git", ["-C", root, ...args], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

export function commit(root: string): void {
  git(root, "add", ".");
  git(
    root,
    "-c",
    "gc.auto=0",
    "-c",
    "maintenance.auto=false",
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "-qm",
    "fixture",
  );
}

function execAsync(file: string, args: string[], cwd: string): Promise<CmdResult> {
  return new Promise((resolve) => {
    execFile(
      file,
      args,
      { cwd, encoding: "utf8", maxBuffer: 8 * 1024 * 1024 },
      (err, out, errOut) => {
        const code = err === null ? 0 : typeof err.code === "number" ? err.code : 1;
        resolve({ status: code, stdout: out, stderr: errOut });
      },
    );
  });
}

export function runNode(root: string, script: string, ...args: string[]): Promise<CmdResult> {
  return execAsync(process.execPath, [script, ...args], join(root, "engine"));
}

function runBin(root: string, bin: string, ...args: string[]): Promise<CmdResult> {
  return execAsync(bin, args, join(root, "engine"));
}

export function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

export function writeJson(path: string, value: unknown): void {
  writeFileSync(path, JSON.stringify(value));
}

export async function printConfig(
  root: string,
  file: string,
): Promise<{
  rules: Record<string, unknown>;
  overrides: { files?: string[]; excludeFiles?: string[]; rules?: Record<string, unknown> }[];
}> {
  const result = await runNode(root, oxlintBin, "--threads=1", "--print-config", file);
  assert.equal(result.status, 0, result.stderr);
  const parsed = JSON.parse(result.stdout) as {
    rules?: Record<string, unknown>;
    overrides?: { files?: string[]; excludeFiles?: string[]; rules?: Record<string, unknown> }[];
  };
  return { rules: parsed.rules ?? {}, overrides: parsed.overrides ?? [] };
}

export async function assertGuardRejects(
  root: string,
  expected: string | readonly string[],
  label = "",
): Promise<void> {
  const result = await runNode(root, guard);
  assert.equal(result.status, 1, `${label} should fail: ${result.stderr}`);
  for (const text of typeof expected === "string" ? [expected] : expected)
    assert.ok(result.stderr.includes(text), `${label} expected ${text}: ${result.stderr}`);
}

export async function assertRatchetRejects(
  root: string,
  base: string,
  expected: readonly string[],
): Promise<void> {
  const result = await runBin(root, ratchet, "--base", base, "--config", "engine/.oxlintrc.json");
  assert.equal(result.status, 1, result.stderr);
  for (const text of expected) assert.ok(result.stderr.includes(text), text);
}

export async function lintRuleCodes(
  root: string,
  file: string,
  configFlag?: string,
): Promise<string[]> {
  const args = configFlag === undefined ? [] : ["-c", configFlag];
  const result = await runNode(root, oxlintBin, "--threads=1", ...args, "-f", "json", file);
  const parsed = JSON.parse(result.stdout) as { diagnostics?: { code?: string }[] };
  return (parsed.diagnostics ?? []).map((entry) => entry.code ?? "");
}

export function readProtectedRules(config: Config): string[] {
  const entry = config.rules["swarmready/no-policy-suppression"] as [string, { rules: string[] }];
  return entry[1].rules;
}

export function fixture(t: import("node:test").TestContext): { root: string; config: Config } {
  const root = mkdtempSync(join(tmpdir(), "ao-oxlint-guard-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "engine/tooling/test-timing"), { recursive: true });
  git(root, "init", "-q");
  writeFileSync(
    join(root, ".git/info/exclude"),
    "node_modules\ntooling/regex-rule.ts\ntooling/prototype-rule.ts\ntooling/test-timing/rules.ts\n",
  );
  symlinkSync(join(engine, "node_modules"), join(root, "engine/node_modules"), "dir");
  for (const name of ["regex-rule.ts", "prototype-rule.ts"])
    symlinkSync(join(engine, "tooling", name), join(root, "engine/tooling", name));
  symlinkSync(
    join(engine, "tooling/test-timing/rules.ts"),
    join(root, "engine/tooling/test-timing/rules.ts"),
  );
  copyFileSync(timingPath, join(root, "engine/tooling/test-timing/oxlint.json"));
  const config = readJson<Config>(join(engine, ".oxlintrc.json"));
  writeJson(join(root, "engine/.oxlintrc.json"), config);
  writeFileSync(join(root, "engine/tsconfig.json"), '{"include":["*.ts","src/**/*.ts"]}');
  mkdirSync(join(root, "engine/src"));
  writeFileSync(join(root, "engine/src/main.ts"), "export const main = 1;\n");
  commit(root);
  return { root, config };
}

export function writeTempPreset(root: string, preset: Config): string {
  mkdirSync(join(root, "engine/presets"), { recursive: true });
  const file = join(root, "engine/presets/node-cli.json");
  writeJson(file, {
    ...preset,
    jsPlugins: ["../node_modules/@swarm-ax/swarmready/dist/index.js"],
  });
  return "./presets/node-cli.json";
}

export function withPresetOverride(
  root: string,
  config: Config,
  override: Override,
  sourcePath: string,
  sourceContent: string,
): void {
  const preset = readJson<Config>(presetPath);
  preset.overrides.push(override);
  writeJson(join(root, "engine/.oxlintrc.json"), {
    ...structuredClone(config),
    extends: [writeTempPreset(root, preset)],
  });
  writeFileSync(join(root, "engine", sourcePath), sourceContent);
  commit(root);
}

function withLocalOverride(
  root: string,
  config: Config,
  override: Override,
  sourcePath: string,
  sourceContent: string,
): void {
  const next = structuredClone(config);
  next.overrides.push(override);
  writeJson(join(root, "engine/.oxlintrc.json"), next);
  writeFileSync(join(root, "engine", sourcePath), sourceContent);
  commit(root);
}

export async function assertPresetAliasRejected(
  root: string,
  config: Config,
  override: Override,
  sourcePath: string,
  sourceContent: string,
  oxlintCode: string,
  expectedRule: string,
  label: string,
): Promise<void> {
  withPresetOverride(root, config, override, sourcePath, sourceContent);
  assert.ok(!(await lintRuleCodes(root, sourcePath)).includes(oxlintCode));
  await assertGuardRejects(root, expectedRule, label);
}

export async function assertLocalAliasRejected(
  root: string,
  config: Config,
  override: Override,
  sourcePath: string,
  sourceContent: string,
  oxlintCode: string,
  expectedRule: string,
  label: string,
): Promise<void> {
  withLocalOverride(root, config, override, sourcePath, sourceContent);
  assert.ok(!(await lintRuleCodes(root, sourcePath)).includes(oxlintCode));
  await assertGuardRejects(root, expectedRule, label);
}

export function withPresetTestFiles(
  root: string,
  config: Config,
  mutate: (entry: Override) => void,
): void {
  const preset = readJson<Config>(presetPath);
  const testOverride = preset.overrides.find((entry) =>
    entry.files.some((glob) => glob.includes("{test,spec}")),
  );
  assert.ok(testOverride, "expected preset test override with {test,spec}");
  mutate(testOverride);
  writeJson(join(root, "engine/.oxlintrc.json"), {
    ...structuredClone(config),
    extends: [writeTempPreset(root, preset)],
  });
}
