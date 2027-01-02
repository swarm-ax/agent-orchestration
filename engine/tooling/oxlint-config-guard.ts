import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";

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
const POLICY_RULE = "swarmready/no-policy-suppression";
const TEST_TIMING_CONFIG = "engine/tooling/test-timing/oxlint.json";

type OxlintOverride = { rules?: unknown };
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

function loadConfigLayers(filePath: string, seen = new Set<string>()): OxlintConfig[] {
  const resolved = resolve(filePath);
  const label = relative(root, resolved) || resolved;
  if (seen.has(resolved)) throw new Error(`${label}: circular extends reference.`);
  if (!statSync(resolved).isFile()) throw new Error(`${label}: extends target must be a file.`);
  const config = parseJsonObject(readFileSync(resolved, "utf8"), label) as OxlintConfig;
  seen.add(resolved);
  const layers: OxlintConfig[] = [];
  if (config.extends !== undefined) {
    if (!Array.isArray(config.extends)) throw new Error(`${label}: extends must be an array.`);
    for (const target of config.extends) {
      if (typeof target !== "string" || !target.trim())
        throw new Error(`${label}: extends entries must be non-empty strings.`);
      layers.push(...loadConfigLayers(resolve(dirname(resolved), target), seen));
    }
  }
  seen.delete(resolved);
  layers.push(config);
  return layers;
}

function collectActiveOverrideRules(layers: OxlintConfig[], label: string): Set<string> {
  const active = new Set<string>();
  for (const layer of layers) {
    if (layer.overrides === undefined) continue;
    if (!Array.isArray(layer.overrides)) throw new Error(`${label}: overrides must be an array.`);
    for (const entry of layer.overrides) {
      if (!isPlainObject(entry)) throw new Error(`${label}: override entry must be an object.`);
      for (const [rule, value] of readRuleEntries((entry as OxlintOverride).rules, label)) {
        if (isRuleActive(value, `${label}[${rule}]`)) active.add(normalizeRuleId(rule));
      }
    }
  }
  return active;
}

function collectTestTimingRules(): Set<string> {
  const active = new Set<string>();
  const path = join(root, TEST_TIMING_CONFIG);
  try {
    if (!lstatSync(path).isFile()) throw new Error(`${TEST_TIMING_CONFIG}: use a regular file.`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return active;
    throw error;
  }
  const config = parseJsonObject(readFileSync(path, "utf8"), TEST_TIMING_CONFIG);
  for (const [rule, value] of readRuleEntries(config["rules"], TEST_TIMING_CONFIG)) {
    if (isRuleActive(value, `${TEST_TIMING_CONFIG}[${rule}]`)) active.add(normalizeRuleId(rule));
  }
  return active;
}

function readProtectedRules(rootEntries: Map<string, unknown>): string[] {
  const entry = rootEntries.get(POLICY_RULE);
  const message = `engine/.oxlintrc.json: rules["${POLICY_RULE}"] must be active with a non-empty rules list.`;
  if (!Array.isArray(entry) || !isRuleActive(entry, `rules["${POLICY_RULE}"]`))
    throw new Error(message);
  const options: unknown = entry[1];
  const rules = isPlainObject(options) ? options["rules"] : undefined;
  if (!Array.isArray(rules) || rules.length === 0) throw new Error(message);
  const names: string[] = [];
  for (const item of rules) {
    if (typeof item !== "string" || !item.trim()) throw new Error(message);
    names.push(item);
  }
  return names;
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
  const localOverrideActive = collectActiveOverrideRules(
    [localLayer],
    "engine/.oxlintrc.json overrides",
  );
  const presetOverrideActive = collectActiveOverrideRules(
    presetLayers,
    "extended preset overrides",
  );
  const testTimingActive = collectTestTimingRules();
  const inactive = protectedRules.filter((rule) => {
    const id = normalizeRuleId(rule);
    if (rootActive.get(id) === true) return false;
    if (SCOPED_LOCAL_OVERRIDE_RULES.has(id) && localOverrideActive.has(id)) return false;
    if (SCOPED_PRESET_OVERRIDE_RULES.has(id) && presetOverrideActive.has(id)) return false;
    if (id.startsWith("test-timing/") && testTimingActive.has(id)) return false;
    return true;
  });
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
