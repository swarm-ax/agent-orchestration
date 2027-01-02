import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";

// Provisional until swarm-ax/swarmready#304 (nested configs) and swarm-ax/swarmready#305 (type options).
const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
const files = execFileSync(
  "git",
  [
    "-C",
    root,
    "ls-files",
    "-z",
    "--cached",
    "--others",
    "--exclude-standard",
    "--",
    "engine/",
    ".swarmready/oxlint-nested/",
  ],
  { encoding: "utf8" },
)
  .split("\0")
  .filter(Boolean);

function readRegular(file: string): Buffer {
  const path = join(root, file);
  if (!lstatSync(path).isFile()) throw new Error(`${file}: use a regular file.`);
  return readFileSync(path);
}

type OxlintConfig = {
  options?: { typeAware?: boolean; typeCheck?: boolean };
  ignorePatterns?: unknown;
  extends?: string[];
  rules?: Record<string, unknown>;
  overrides?: { rules?: Record<string, unknown> }[];
};

function isRuleEnabled(entry: unknown): boolean {
  const severity: unknown = Array.isArray(entry) ? entry[0] : entry;
  return severity !== undefined && severity !== "off" && severity !== 0 && severity !== "allow";
}

function loadConfigLayers(configPath: string, seen = new Set<string>()): OxlintConfig[] {
  const abs = resolve(configPath);
  if (seen.has(abs)) return [];
  seen.add(abs);
  const layer = JSON.parse(readFileSync(abs, "utf8")) as OxlintConfig;
  const layers: OxlintConfig[] = [];
  for (const extended of layer.extends ?? []) {
    layers.push(...loadConfigLayers(resolve(dirname(abs), extended), seen));
  }
  layers.push(layer);
  return layers;
}

const config = JSON.parse(readRegular("engine/.oxlintrc.json").toString()) as OxlintConfig;
for (const option of ["typeAware", "typeCheck"] as const) {
  if (config.options?.[option] !== true)
    throw new Error(`engine/.oxlintrc.json: set options.${option} to true.`);
}

// Oxlint does not type-check a file it skips, so nothing may hide a tracked source file from it.
if (JSON.stringify(config.ignorePatterns) !== '["**/node_modules/**"]')
  throw new Error('engine/.oxlintrc.json: set ignorePatterns to ["**/node_modules/**"].');
// Oxlint names the files it will lint; git's reading of ignore rules differs (e.g. braces).
const engineDir = join(root, "engine");

const SCOPED_LOCAL_OVERRIDE_RULES = new Set([
  "parity/no-raw-regex",
  "parity/no-unguarded-write",
  "swarmready/no-internal-barrels",
]);
const SCOPED_PRESET_OVERRIDE_RULES = new Set([
  "swarmready/no-file-handoff-by-existence",
  "swarmready/no-fixed-listen-ports",
  "swarmready/no-long-fixed-sleeps",
  "swarmready/no-real-time-sleeps",
  "swarmready/no-short-runtime-timeouts",
  "swarmready/no-skipped-node-tests",
  "swarmready/no-unit-child-processes",
  "swarmready/no-wall-clock-assertions",
]);

const layers = loadConfigLayers(join(engineDir, ".oxlintrc.json"));
const presetLayers = layers.slice(0, -1);
const localLayer = layers.at(-1);
const rootRules = new Map<string, boolean>();
for (const layer of layers) {
  for (const [rule, entry] of Object.entries(layer.rules ?? {})) {
    rootRules.set(rule, isRuleEnabled(entry));
  }
}
const presetOverrideActive = new Set<string>();
for (const layer of presetLayers) {
  for (const override of layer.overrides ?? []) {
    for (const [rule, entry] of Object.entries(override.rules ?? {})) {
      if (isRuleEnabled(entry)) presetOverrideActive.add(rule);
    }
  }
}
const localOverrideActive = new Set<string>();
for (const override of localLayer?.overrides ?? []) {
  for (const [rule, entry] of Object.entries(override.rules ?? {})) {
    if (isRuleEnabled(entry)) localOverrideActive.add(rule);
  }
}
const testTimingRoot = new Map<string, boolean>();
const testTimingOverrides = new Set<string>();
const testTimingConfig = join(engineDir, "tooling/test-timing/oxlint.json");
if (existsSync(testTimingConfig)) {
  for (const layer of loadConfigLayers(testTimingConfig)) {
    for (const [rule, entry] of Object.entries(layer.rules ?? {})) {
      testTimingRoot.set(rule, isRuleEnabled(entry));
    }
    for (const override of layer.overrides ?? []) {
      for (const [rule, entry] of Object.entries(override.rules ?? {})) {
        if (isRuleEnabled(entry)) testTimingOverrides.add(rule);
      }
    }
  }
}
const policyRule = config.rules?.["swarmready/no-policy-suppression"];
const protectedRules =
  Array.isArray(policyRule) &&
  policyRule.length >= 2 &&
  typeof policyRule[1] === "object" &&
  policyRule[1] !== null &&
  "rules" in policyRule[1] &&
  Array.isArray((policyRule[1] as { rules?: unknown }).rules)
    ? (policyRule[1] as { rules: unknown[] }).rules.filter(
        (rule): rule is string => typeof rule === "string",
      )
    : [];
if (protectedRules.length === 0)
  throw new Error(
    'engine/.oxlintrc.json: set rules["swarmready/no-policy-suppression"] with a nonempty rules list.',
  );
const missingRules = protectedRules.filter(
  (rule) =>
    rootRules.get(rule) !== true &&
    !(SCOPED_PRESET_OVERRIDE_RULES.has(rule) && presetOverrideActive.has(rule)) &&
    !(
      rule.startsWith("test-timing/") &&
      (testTimingRoot.get(rule) === true || testTimingOverrides.has(rule))
    ) &&
    !(SCOPED_LOCAL_OVERRIDE_RULES.has(rule) && localOverrideActive.has(rule)),
);
if (missingRules.length > 0)
  throw new Error(
    `engine/.oxlintrc.json: protected rules listed in swarmready/no-policy-suppression are not active in the effective Oxlint config: ${missingRules.join(", ")}. Enable them in engine/.oxlintrc.json or in an extended on-disk preset.`,
  );
function listFiles(bin: string, ...args: string[]): string[] {
  return execFileSync(
    process.execPath,
    [join(import.meta.dirname, "../node_modules", bin), ...args],
    { cwd: engineDir, encoding: "utf8", maxBuffer: 8 * 1024 * 1024 },
  )
    .split(/\r?\n/u)
    .filter(Boolean)
    .map((path) => resolve(engineDir, path));
}
const linted = new Set(listFiles("oxlint/bin/oxlint", "--debug=files", "."));
// The TypeScript program also reaches files outside engine/ through imports.
const program = listFiles("tsrs/bin/tsrs", "--listFilesOnly").filter(
  (path) => !path.endsWith(".json"),
);
const tracked = execFileSync("git", ["-C", root, "ls-files", "-z", "--cached", "--", "engine/"], {
  encoding: "utf8",
})
  .split("\0")
  .filter((path) => /\.[cm]?[jt]sx?$/u.test(path))
  .map((path) => join(root, path))
  .filter((path) => existsSync(path));
const skipped = [...new Set([...tracked, ...program])]
  .filter((path) => !path.split(sep).includes("node_modules") && !linted.has(path))
  .map((path) => relative(root, path));
if (skipped.length)
  throw new Error(
    `Oxlint skips these sources, so it does not type-check them: ${skipped.join(", ")}. Remove the matching .gitignore or .eslintignore rule, or keep imported sources under engine/.`,
  );

const allowed = new Map<string, string>();
for (const file of files.filter((path) => path.startsWith(".swarmready/oxlint-nested/"))) {
  if (!file.endsWith(".json")) throw new Error(`${file}: use a JSON allowlist fragment.`);
  const fragment = JSON.parse(readRegular(file).toString()) as {
    path?: unknown;
    sha256?: unknown;
    reason?: unknown;
  };
  if (
    typeof fragment.path !== "string" ||
    typeof fragment.sha256 !== "string" ||
    !/^[a-f0-9]{64}$/u.test(fragment.sha256) ||
    typeof fragment.reason !== "string" ||
    !fragment.reason.trim() ||
    allowed.has(fragment.path)
  )
    throw new Error(`${file}: provide a unique path, sha256 and nonempty reason.`);
  allowed.set(fragment.path, fragment.sha256);
}
for (const file of files.filter(
  (path) => path.startsWith("engine/") && path !== "engine/.oxlintrc.json",
)) {
  if (
    !/^\.oxlintrc(?:\.(?:json|jsonc|js|cjs|mjs|ts|cts|mts))?$/u.test(basename(file)) &&
    !/^oxlint\.config\.(?:js|cjs|mjs|ts|cts|mts)$/u.test(basename(file))
  )
    continue;
  const digest = createHash("sha256").update(readRegular(file)).digest("hex");
  if (allowed.get(file) !== digest)
    throw new Error(
      `${file}: remove the nested config or add a reviewed .swarmready/oxlint-nested/ JSON fragment with path, sha256 ${digest}, and reason.`,
    );
  allowed.delete(file);
}
if (allowed.size)
  throw new Error(
    `Remove stale nested Oxlint allowlist entries: ${[...allowed.keys()].join(", ")}.`,
  );
