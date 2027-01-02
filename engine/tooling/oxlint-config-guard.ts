import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, matchesGlob, relative, resolve, sep } from "node:path";

const TEST_EXTENSIONS = ["js", "cjs", "mjs", "jsx", "ts", "cts", "mts", "tsx"];
const PRESET_TEST_PROBES = ["test", "spec"].flatMap((kind) =>
  TEST_EXTENSIONS.map((ext) => `src/main.${kind}.${ext}`),
);
const PRESET_FIXTURE_PROBES = [
  ...PRESET_TEST_PROBES,
  ...["__fixtures__", "fixtures", "test-fixtures", "test-helpers"].map(
    (dir) => `src/${dir}/helper.ts`,
  ),
];
const SCOPED_LOCAL_OVERRIDE_PROBES = new Map<string, readonly string[]>([
  ["parity/no-raw-regex", ["src/main.ts", "src/nested/main.ts"]],
  [
    "parity/no-unguarded-write",
    ["src/commands/main.ts", "src/commands-dispatch/main.ts", "src/plan-catalog/main.ts"],
  ],
  ["swarmready/no-internal-barrels", ["src/index.ts", "src/mod/index.ts"]],
]);
const SCOPED_PRESET_OVERRIDE_PROBES = new Map<string, readonly string[]>([
  ["swarmready/no-file-handoff-by-existence", PRESET_TEST_PROBES],
  ["swarmready/no-fixed-listen-ports", PRESET_FIXTURE_PROBES],
  ["swarmready/no-long-fixed-sleeps", PRESET_TEST_PROBES],
  ["swarmready/no-real-time-sleeps", PRESET_TEST_PROBES],
  ["swarmready/no-short-runtime-timeouts", PRESET_TEST_PROBES],
  ["swarmready/no-skipped-node-tests", PRESET_TEST_PROBES],
  ["swarmready/no-unit-child-processes", PRESET_FIXTURE_PROBES],
  ["swarmready/no-wall-clock-assertions", PRESET_TEST_PROBES],
]);
const POLICY_RULE = "swarmready/no-policy-suppression";
const TEST_TIMING_CONFIG = "engine/tooling/test-timing/oxlint.json";
const MAX_BRACE_EXPANSIONS = 1024;

type ParsedOverride = {
  files: string[];
  excludeFiles: string[];
  rules: Map<string, boolean>;
};
type OxlintConfig = {
  options?: { typeAware?: boolean; typeCheck?: boolean };
  ignorePatterns?: unknown;
  extends?: unknown;
  rules?: unknown;
  overrides?: unknown;
};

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

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readRegular(file: string): Buffer {
  const path = join(root, file);
  if (!lstatSync(path).isFile()) throw new Error(`${file}: use a regular file.`);
  return readFileSync(path);
}

function parseJsonObject(source: string, label: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(source);
  if (!isPlainObject(parsed)) throw new Error(`${label}: expected a JSON object.`);
  return parsed;
}

function normalizeRuleId(name: string): string {
  return name.includes("/") ? name : `eslint/${name}`;
}

function isRuleActive(entry: unknown, label: string): boolean {
  const severity: unknown = Array.isArray(entry) ? entry[0] : entry;
  if (severity === "error" || severity === "deny" || severity === 2) return true;
  if (severity === "warn" || severity === 1) return true;
  if (severity === "off" || severity === "allow" || severity === 0) return false;
  throw new Error(`${label}: invalid rule severity ${JSON.stringify(severity)}.`);
}

function readRuleEntries(value: unknown, label: string): [string, unknown][] {
  if (value === undefined) return [];
  if (!isPlainObject(value)) throw new Error(`${label}: rules must be a JSON object.`);
  return Object.entries(value);
}

function readStringArray(value: unknown, label: string): string[] {
  if (!Array.isArray(value)) throw new Error(`${label}: expected an array of strings.`);
  const result: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || !item.trim())
      throw new Error(`${label}: entries must be non-empty strings.`);
    result.push(item);
  }
  return result;
}

function expandBraces(pattern: string): string[] {
  const expanded = [pattern];
  const output: string[] = [];
  while (expanded.length) {
    const current = expanded.pop();
    if (current === undefined) continue;
    const match = /\{([^{}]*)\}/u.exec(current);
    if (!match) {
      output.push(current);
      continue;
    }
    const [whole, inner = ""] = match;
    const parts = inner.split(",");
    if (output.length + expanded.length + parts.length > MAX_BRACE_EXPANSIONS)
      throw new Error(`Glob pattern expands past ${MAX_BRACE_EXPANSIONS} variants: ${pattern}`);
    const before = current.slice(0, match.index);
    const after = current.slice(match.index + whole.length);
    for (const part of parts) expanded.push(before + part + after);
  }
  return output;
}

function matchesPattern(file: string, raw: string): boolean {
  const normalized = raw.startsWith("./") ? raw.slice(2) : raw.includes("/") ? raw : `**/${raw}`;
  return expandBraces(normalized).some((pattern) => matchesGlob(file, pattern));
}

function overrideMatches(file: string, entry: ParsedOverride): boolean {
  let matched = false;
  for (const raw of entry.files) {
    if (raw.startsWith("!")) {
      if (matchesPattern(file, raw.slice(1))) matched = false;
    } else if (matchesPattern(file, raw)) matched = true;
  }
  return matched && !entry.excludeFiles.some((raw) => matchesPattern(file, raw));
}

function isRuleActiveForProbe(
  overrides: ParsedOverride[],
  ruleId: string,
  probe: string,
  initial: boolean,
): boolean {
  let active = initial;
  for (const entry of overrides) {
    if (overrideMatches(probe, entry) && entry.rules.has(ruleId))
      active = entry.rules.get(ruleId) === true;
  }
  return active;
}

function readOverrides(layers: OxlintConfig[], label: string): ParsedOverride[] {
  const parsed: ParsedOverride[] = [];
  for (const layer of layers) {
    if (layer.overrides === undefined) continue;
    if (!Array.isArray(layer.overrides)) throw new Error(`${label}: overrides must be an array.`);
    for (const entry of layer.overrides) {
      if (!isPlainObject(entry)) throw new Error(`${label}: override entry must be an object.`);
      const overrideFiles = readStringArray(entry["files"], `${label}.files`);
      const excludeFiles =
        entry["excludeFiles"] === undefined
          ? []
          : readStringArray(entry["excludeFiles"], `${label}.excludeFiles`);
      const rules = new Map<string, boolean>();
      for (const [rule, value] of readRuleEntries(entry["rules"], label))
        rules.set(normalizeRuleId(rule), isRuleActive(value, `${label}[${rule}]`));
      parsed.push({ files: overrideFiles, excludeFiles, rules });
    }
  }
  return parsed;
}

function findDisabledProtected(
  overrides: ParsedOverride[],
  protectedNames: Map<string, string>,
): string[] {
  const disabled = new Set<string>();
  for (const entry of overrides) {
    for (const [id, active] of entry.rules) {
      const name = protectedNames.get(id);
      if (!active && name !== undefined) disabled.add(name);
    }
  }
  return [...disabled];
}

function loadConfigLayers(filePath: string, seen = new Set<string>()): OxlintConfig[] {
  const resolved = resolve(filePath);
  const label = relative(root, resolved) || resolved;
  if (seen.has(resolved)) throw new Error(`${label}: circular extends reference.`);
  if (!statSync(resolved).isFile()) throw new Error(`${label}: extends target must be a file.`);
  const config = parseJsonObject(readFileSync(resolved, "utf8"), label) as OxlintConfig;
  seen.add(resolved);
  const layers: OxlintConfig[] = [];
  if (config.extends !== undefined) {
    for (const target of readStringArray(config.extends, `${label}.extends`))
      layers.push(...loadConfigLayers(resolve(dirname(resolved), target), seen));
  }
  seen.delete(resolved);
  layers.push(config);
  return layers;
}

function readTestTimingConfig(): { active: Set<string>; overrides: ParsedOverride[] } {
  const active = new Set<string>();
  const path = join(root, TEST_TIMING_CONFIG);
  try {
    if (!lstatSync(path).isFile()) throw new Error(`${TEST_TIMING_CONFIG}: use a regular file.`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { active, overrides: [] };
    throw error;
  }
  const config = parseJsonObject(readFileSync(path, "utf8"), TEST_TIMING_CONFIG) as OxlintConfig;
  for (const [rule, value] of readRuleEntries(config.rules, TEST_TIMING_CONFIG)) {
    if (isRuleActive(value, `${TEST_TIMING_CONFIG}[${rule}]`)) active.add(normalizeRuleId(rule));
  }
  return { active, overrides: readOverrides([config], `${TEST_TIMING_CONFIG} overrides`) };
}

function readProtectedRules(rootEntries: Map<string, unknown>): string[] {
  const entry = rootEntries.get(POLICY_RULE);
  const message = `engine/.oxlintrc.json: rules["${POLICY_RULE}"] must be active with a non-empty rules list.`;
  if (!Array.isArray(entry) || !isRuleActive(entry, `rules["${POLICY_RULE}"]`))
    throw new Error(message);
  const options: unknown = entry[1];
  const rules = isPlainObject(options) ? options["rules"] : undefined;
  if (!Array.isArray(rules) || rules.length === 0) throw new Error(message);
  return readStringArray(rules, `rules["${POLICY_RULE}"].rules`);
}

function checkScopedCoverage(
  rule: string,
  overrides: ParsedOverride[],
  probes: readonly string[],
): string | undefined {
  const missing = probes.filter(
    (probe) => !isRuleActiveForProbe(overrides, normalizeRuleId(rule), probe, false),
  );
  return missing.length ? `${rule} (missing on ${missing[0]})` : undefined;
}

function checkProtectedRules(layers: OxlintConfig[]): void {
  const presetLayers = layers.slice(0, -1);
  const localLayer = layers.at(-1);
  if (localLayer === undefined) throw new Error("engine/.oxlintrc.json: missing config layer.");
  const rootEntries = new Map<string, unknown>();
  const rootActive = new Map<string, boolean>();
  for (const layer of layers) {
    for (const [rule, value] of readRuleEntries(layer.rules, "engine/.oxlintrc.json")) {
      const id = normalizeRuleId(rule);
      rootEntries.set(id, value);
      rootActive.set(id, isRuleActive(value, `rules["${rule}"]`));
    }
  }
  const protectedRules = readProtectedRules(rootEntries);
  const protectedNames = new Map(protectedRules.map((rule) => [normalizeRuleId(rule), rule]));
  const localOverrides = readOverrides([localLayer], "engine/.oxlintrc.json overrides");
  const presetOverrides = readOverrides(presetLayers, "extended preset overrides");
  const testTiming = readTestTimingConfig();
  const presetDisabled = findDisabledProtected(presetOverrides, protectedNames);
  if (presetDisabled.length)
    throw new Error(
      `extended preset overrides disable protected rules: ${presetDisabled.join(", ")}. Remove the disabling overrides from the extended preset.`,
    );
  const timingDisabled = findDisabledProtected(testTiming.overrides, protectedNames);
  if (timingDisabled.length)
    throw new Error(
      `${TEST_TIMING_CONFIG} overrides disable protected rules: ${timingDisabled.join(", ")}. Remove the disabling overrides from ${TEST_TIMING_CONFIG}.`,
    );
  const inactive: string[] = [];
  for (const rule of protectedRules) {
    const id = normalizeRuleId(rule);
    if (rootActive.get(id) === true) continue;
    const localProbes = SCOPED_LOCAL_OVERRIDE_PROBES.get(id);
    if (localProbes !== undefined) {
      const gap = checkScopedCoverage(rule, localOverrides, localProbes);
      if (gap !== undefined) inactive.push(gap);
      continue;
    }
    const presetProbes = SCOPED_PRESET_OVERRIDE_PROBES.get(id);
    if (presetProbes !== undefined) {
      const gap = checkScopedCoverage(rule, presetOverrides, presetProbes);
      if (gap !== undefined) inactive.push(gap);
      continue;
    }
    if (id.startsWith("test-timing/") && testTiming.active.has(id)) continue;
    inactive.push(rule);
  }
  if (inactive.length)
    throw new Error(
      `engine/.oxlintrc.json: protected rules in ${POLICY_RULE} are not active at their required scope: ${[...new Set(inactive)].join(", ")}. Restore global rules at root in engine/.oxlintrc.json (or its extended preset), scoped local rules in local overrides, scoped preset rules in preset overrides, and test-timing/* rules in ${TEST_TIMING_CONFIG}.`,
    );
}

const config = parseJsonObject(
  readRegular("engine/.oxlintrc.json").toString(),
  "engine/.oxlintrc.json",
) as OxlintConfig;
for (const option of ["typeAware", "typeCheck"] as const) {
  if (config.options?.[option] !== true)
    throw new Error(`engine/.oxlintrc.json: set options.${option} to true.`);
}
checkProtectedRules(loadConfigLayers(join(root, "engine/.oxlintrc.json")));

// Oxlint does not type-check a file it skips, so nothing may hide a tracked source file from it.
if (JSON.stringify(config.ignorePatterns) !== '["**/node_modules/**"]')
  throw new Error('engine/.oxlintrc.json: set ignorePatterns to ["**/node_modules/**"].');
// Oxlint names the files it will lint; git's reading of ignore rules differs (e.g. braces).
const engineDir = join(root, "engine");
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
  const fragment = parseJsonObject(readRegular(file).toString(), file) as {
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
