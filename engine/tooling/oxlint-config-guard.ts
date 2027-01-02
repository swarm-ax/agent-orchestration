import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, matchesGlob, relative, resolve, sep } from "node:path";

const EXT_RE = "js|cjs|mjs|jsx|ts|cts|mts|tsx";
const TEST_FILE_RE = new RegExp(`\\.(?:test|spec)\\.(?:${EXT_RE})$`, "u");
const FIXTURE_FILE_RE = new RegExp(
  `(?:^|/)(?:__fixtures__|fixtures|test-fixtures|test-helpers)/.*\\.(?:${EXT_RE})$`,
  "u",
);
const POLICY_RULE = "swarmready/no-policy-suppression";
const TEST_TIMING_CONFIG = "engine/tooling/test-timing/oxlint.json";
const LOCAL_SCOPED_PROBES = new Map<string, readonly string[]>([
  ["parity/no-raw-regex", ["src/main.ts", "src/nested/main.ts"]],
  [
    "parity/no-unguarded-write",
    ["src/commands/main.ts", "src/commands-dispatch/main.ts", "src/plan-catalog/main.ts"],
  ],
  ["swarmready/no-internal-barrels", ["src/index.ts", "src/mod/index.ts"]],
]);
const PRESET_FIXTURE_RULES = new Set([
  "swarmready/no-fixed-listen-ports",
  "swarmready/no-unit-child-processes",
]);
const PRESET_RULES = new Set([
  "swarmready/no-file-handoff-by-existence",
  "swarmready/no-long-fixed-sleeps",
  "swarmready/no-real-time-sleeps",
  "swarmready/no-short-runtime-timeouts",
  "swarmready/no-skipped-node-tests",
  "swarmready/no-wall-clock-assertions",
  ...PRESET_FIXTURE_RULES,
]);

type ParsedOverride = {
  files: { negated: boolean; match: (file: string) => boolean }[];
  excludeFiles: ((file: string) => boolean)[];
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
const lsArgs = [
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
];
const files = execFileSync("git", lsArgs, { encoding: "utf8" }).split("\0").filter(Boolean);
const engineFiles = files
  .filter((p) => p.startsWith("engine/") && !p.includes("/node_modules/"))
  .map((p) => p.slice(7));
const PREFIXES = ["", "src/", "tooling/"];
const PRESET_TEST_PROBES = [
  ...new Set([
    ...PREFIXES.flatMap((d) =>
      ["test", "spec"].flatMap((k) => EXT_RE.split("|").map((e) => `${d}main.${k}.${e}`)),
    ),
    ...engineFiles.filter((p) => TEST_FILE_RE.test(p)),
  ]),
];
const PRESET_FIXTURE_PROBES = [
  ...new Set([
    ...PRESET_TEST_PROBES,
    ...PREFIXES.flatMap((d) =>
      ["__fixtures__", "fixtures", "test-fixtures", "test-helpers"].map(
        (s) => `${d}${s}/helper.ts`,
      ),
    ),
    ...engineFiles.filter((p) => FIXTURE_FILE_RE.test(p)),
  ]),
];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function readRegular(file: string): Buffer {
  if (!lstatSync(join(root, file)).isFile()) throw new Error(`${file}: use a regular file.`);
  return readFileSync(join(root, file));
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
  const s: unknown = Array.isArray(entry) ? entry[0] : entry;
  if (s === "error" || s === "deny" || s === 2 || s === "warn" || s === 1) return true;
  if (s === "off" || s === "allow" || s === 0) return false;
  throw new Error(`${label}: invalid rule severity ${JSON.stringify(s)}.`);
}
function readRuleEntries(value: unknown, label: string): [string, unknown][] {
  if (value === undefined) return [];
  if (!isPlainObject(value)) throw new Error(`${label}: rules must be a JSON object.`);
  return Object.entries(value);
}
function readStringArray(value: unknown, label: string): string[] {
  if (!Array.isArray(value)) throw new Error(`${label}: expected an array of strings.`);
  return value.map((item: unknown) => {
    if (typeof item !== "string" || !item.trim())
      throw new Error(`${label}: entries must be non-empty strings.`);
    return item;
  });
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
    if (output.length + expanded.length + parts.length > 1024)
      throw new Error(`Glob pattern expands past 1024 variants: ${pattern}`);
    const before = current.slice(0, match.index);
    const after = current.slice(match.index + whole.length);
    for (const part of parts) expanded.push(before + part + after);
  }
  return output;
}
function compileGlob(pattern: string): (file: string) => boolean {
  if (
    /[[\]\\?]/u.test(pattern) ||
    /(?:[^/]\*\*|\*\*[^/])/u.test(pattern) ||
    /(?:^|\/)\./u.test(pattern)
  )
    return (file) => matchesGlob(file, pattern);
  const body = pattern
    .replaceAll(/[.+^$|()]/gu, "\\$&")
    .replace(/\/\*\*$/u, "/.+")
    .replaceAll(/\*\*\/|\*\*|\*/gu, (t) =>
      t === "**/" ? "(?:.*/)?" : t === "**" ? ".*" : "[^/]*",
    );
  const re = new RegExp(`^${body}$`, "u");
  return (file) => (/(?:^|\/)\./u.test(file) ? matchesGlob(file, pattern) : re.test(file));
}
function compilePattern(raw: string): (file: string) => boolean {
  const normalized = raw.startsWith("./") ? raw.slice(2) : raw.includes("/") ? raw : `**/${raw}`;
  const matchers = expandBraces(normalized).map(compileGlob);
  return (file) => matchers.some((match) => match(file));
}
function overrideMatches(file: string, entry: ParsedOverride): boolean {
  let matched = false;
  for (const { negated, match } of entry.files) if (match(file)) matched = !negated;
  return matched && !entry.excludeFiles.some((match) => match(file));
}
function readOverrides(layers: OxlintConfig[], label: string): ParsedOverride[] {
  const parsed: ParsedOverride[] = [];
  for (const layer of layers) {
    if (layer.overrides === undefined) continue;
    if (!Array.isArray(layer.overrides)) throw new Error(`${label}: overrides must be an array.`);
    for (const entry of layer.overrides) {
      if (!isPlainObject(entry)) throw new Error(`${label}: override entry must be an object.`);
      const overrideFiles = readStringArray(entry["files"], `${label}.files`).map((raw) => ({
        negated: raw.startsWith("!"),
        match: compilePattern(raw.startsWith("!") ? raw.slice(1) : raw),
      }));
      const excludeFiles =
        entry["excludeFiles"] === undefined
          ? []
          : readStringArray(entry["excludeFiles"], `${label}.excludeFiles`).map(compilePattern);
      const { active: rules } = readMergedRules([{ rules: entry["rules"] }], label);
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
function readMergedRules(layers: OxlintConfig[], label: string) {
  const entries = new Map<string, unknown>();
  const active = new Map<string, boolean>();
  for (const layer of layers) {
    for (const [rule, value] of readRuleEntries(layer.rules, label)) {
      const id = normalizeRuleId(rule);
      entries.set(id, value);
      active.set(id, isRuleActive(value, `${label}[${rule}]`));
    }
  }
  return { entries, active };
}
function readTestTimingConfig(): { active: Set<string>; overrides: ParsedOverride[] } {
  const path = join(root, TEST_TIMING_CONFIG);
  try {
    if (!lstatSync(path).isFile()) throw new Error(`${TEST_TIMING_CONFIG}: use a regular file.`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      return { active: new Set(), overrides: [] };
    throw error;
  }
  const layers = loadConfigLayers(path);
  const merged = readMergedRules(layers, TEST_TIMING_CONFIG);
  const active = new Set([...merged.active].filter(([, on]) => on).map(([id]) => id));
  return { active, overrides: readOverrides(layers, `${TEST_TIMING_CONFIG} overrides`) };
}
function readProtectedRules(rootEntries: Map<string, unknown>): string[] {
  const entry = rootEntries.get(POLICY_RULE);
  const message = `engine/.oxlintrc.json: rules["${POLICY_RULE}"] must be active with a non-empty rules list.`;
  if (!Array.isArray(entry) || !isRuleActive(entry, `rules["${POLICY_RULE}"]`))
    throw new Error(message);
  const rules = isPlainObject(entry[1]) ? entry[1]["rules"] : undefined;
  if (!Array.isArray(rules) || rules.length === 0) throw new Error(message);
  return readStringArray(rules, `rules["${POLICY_RULE}"].rules`);
}
function checkScopedCoverage(
  rule: string,
  overrides: ParsedOverride[],
  probes: readonly string[],
): string | undefined {
  const id = normalizeRuleId(rule);
  const relevant = overrides.filter((entry) => entry.rules.has(id));
  for (const probe of probes) {
    let active = false;
    for (const entry of relevant) {
      if (overrideMatches(probe, entry)) active = entry.rules.get(id) === true;
    }
    if (!active) return `${rule} (missing on ${probe})`;
  }
  return undefined;
}
function checkProtectedRules(layers: OxlintConfig[]): void {
  const localLayer = layers.at(-1);
  if (localLayer === undefined) throw new Error("engine/.oxlintrc.json: missing config layer.");
  const { entries: rootEntries, active: rootActive } = readMergedRules(
    layers,
    "engine/.oxlintrc.json",
  );
  const protectedRules = readProtectedRules(rootEntries);
  const protectedNames = new Map(protectedRules.map((rule) => [normalizeRuleId(rule), rule]));
  const localOverrides = readOverrides([localLayer], "engine/.oxlintrc.json overrides");
  const presetOverrides = readOverrides(layers.slice(0, -1), "extended preset overrides");
  const testTiming = readTestTimingConfig();
  for (const [label, overrides] of [
    ["extended preset", presetOverrides],
    [TEST_TIMING_CONFIG, testTiming.overrides],
  ] as const) {
    const disabled = findDisabledProtected(overrides, protectedNames);
    if (disabled.length)
      throw new Error(
        `${label} overrides disable protected rules: ${disabled.join(", ")}. Remove the disabling overrides from ${label}.`,
      );
  }
  const inactive: string[] = [];
  for (const rule of protectedRules) {
    const id = normalizeRuleId(rule);
    if (rootActive.get(id) === true) continue;
    const localProbes = LOCAL_SCOPED_PROBES.get(id);
    const scope: readonly [ParsedOverride[], readonly string[]] | undefined =
      localProbes !== undefined
        ? [localOverrides, localProbes]
        : PRESET_RULES.has(id)
          ? [
              presetOverrides,
              PRESET_FIXTURE_RULES.has(id) ? PRESET_FIXTURE_PROBES : PRESET_TEST_PROBES,
            ]
          : undefined;
    if (scope !== undefined) {
      const gap = checkScopedCoverage(rule, scope[0], scope[1]);
      if (gap !== undefined) inactive.push(gap);
    } else if (!(id.startsWith("test-timing/") && testTiming.active.has(id))) {
      inactive.push(rule);
    }
  }
  if (inactive.length)
    throw new Error(
      `engine/.oxlintrc.json: protected rules in ${POLICY_RULE} are not active at their required scope: ${[...new Set(inactive)].join(", ")}. Restore global rules at root in engine/.oxlintrc.json (or its extended preset), scoped local rules in local overrides, scoped preset rules in preset overrides, and test-timing/* rules in ${TEST_TIMING_CONFIG}.`,
    );
}

function readJsonObject(file: string): Record<string, unknown> {
  return parseJsonObject(readRegular(file).toString(), file);
}
const config = readJsonObject("engine/.oxlintrc.json") as OxlintConfig;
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
const listFiles = (bin: string, ...args: string[]): string[] =>
  execFileSync(process.execPath, [join(import.meta.dirname, "../node_modules", bin), ...args], {
    cwd: engineDir,
    encoding: "utf8",
    maxBuffer: 8 * 1024 * 1024,
  })
    .split(/\r?\n/u)
    .filter(Boolean)
    .map((path) => resolve(engineDir, path));
const linted = new Set(listFiles("oxlint/bin/oxlint", "--debug=files", "."));
// The TypeScript program also reaches files outside engine/ through imports.
const program = listFiles("tsrs/bin/tsrs", "--listFilesOnly").filter((p) => !p.endsWith(".json"));
const tracked = execFileSync("git", [...lsArgs.slice(0, 4), "--cached", "--", "engine/"], {
  encoding: "utf8",
})
  .split("\0")
  .filter((p) => /\.[cm]?[jt]sx?$/u.test(p))
  .map((p) => join(root, p))
  .filter((p) => existsSync(p));
const skipped = [...new Set([...tracked, ...program])]
  .filter((p) => !p.split(sep).includes("node_modules") && !linted.has(p))
  .map((p) => relative(root, p));
if (skipped.length)
  throw new Error(
    `Oxlint skips these sources, so it does not type-check them: ${skipped.join(", ")}. Remove the matching .gitignore or .eslintignore rule, or keep imported sources under engine/.`,
  );

const allowed = new Map<string, string>();
for (const file of files.filter((p) => p.startsWith(".swarmready/oxlint-nested/"))) {
  if (!file.endsWith(".json")) throw new Error(`${file}: use a JSON allowlist fragment.`);
  const f = readJsonObject(file) as { path?: unknown; sha256?: unknown; reason?: unknown };
  if (
    typeof f.path !== "string" ||
    typeof f.sha256 !== "string" ||
    !/^[a-f0-9]{64}$/u.test(f.sha256) ||
    typeof f.reason !== "string" ||
    !f.reason.trim() ||
    allowed.has(f.path)
  )
    throw new Error(`${file}: provide a unique path, sha256 and nonempty reason.`);
  allowed.set(f.path, f.sha256);
}
const NESTED_RE =
  /^(?:\.oxlintrc(?:\.(?:jsonc?|js|cjs|mjs|ts|cts|mts))?|oxlint\.config\.(?:js|cjs|mjs|ts|cts|mts))$/u;
for (const file of files.filter((p) => p.startsWith("engine/") && p !== "engine/.oxlintrc.json")) {
  if (!NESTED_RE.test(basename(file))) continue;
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
