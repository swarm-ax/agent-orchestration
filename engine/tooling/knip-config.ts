import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";

const ALLOWED_KEYS = ["entry", "project", "ignoreBinaries"] as const;
type FragmentKey = (typeof ALLOWED_KEYS)[number];
const ALLOWED_KEY_SET = new Set<string>(ALLOWED_KEYS);
const GLOB_META = /[*?[{]/u;

export type KnipConfig = Record<string, unknown> & {
  entry?: string[];
  project?: string[];
  ignoreBinaries?: string[];
};

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isErrnoCode(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === code
  );
}

function readJsonFile(filePath: string, label: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(filePath, "utf8"));
  } catch (error) {
    throw new Error(`Invalid JSON in ${label}: ${String(error)}`);
  }
  if (!isPlainObject(parsed)) {
    throw new Error(`${label} must contain a JSON object`);
  }
  return parsed;
}

function stripPatternAffixes(value: string): string {
  const withoutLead = value.startsWith("!") ? value.slice(1) : value;
  return withoutLead.endsWith("!") ? withoutLead.slice(0, -1) : withoutLead;
}

function validatePatternString(value: unknown, key: FragmentKey, label: string): string {
  if (typeof value !== "string") {
    throw new Error(`${label} field "${key}" must contain only strings`);
  }
  if (value.length === 0 || value !== value.trim()) {
    throw new Error(`Invalid empty or untrimmed pattern "${value}" for "${key}" in ${label}`);
  }
  if (value.includes("\\")) {
    throw new Error(`Backslash is not allowed in "${key}" pattern "${value}" in ${label}`);
  }
  const core = stripPatternAffixes(value);
  if (core.length === 0) {
    throw new Error(`Invalid empty pattern "${value}" for "${key}" in ${label}`);
  }
  if (value.startsWith("/") || core.startsWith("/")) {
    throw new Error(`Leading slash is not allowed in "${key}" pattern "${value}" in ${label}`);
  }
  if (core.split("/").includes("..")) {
    throw new Error(
      `Path traversal ".." is not allowed in "${key}" pattern "${value}" in ${label}`,
    );
  }
  return value;
}

function assertExistingEntryFile(
  engineRoot: string,
  engineRootReal: string,
  pattern: string,
  label: string,
): void {
  const target = pattern.endsWith("!") ? pattern.slice(0, -1) : pattern;
  const fullPath = join(engineRoot, target);
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(fullPath);
  } catch (error) {
    throw new Error(`Entry "${pattern}" in ${label} does not exist: ${String(error)}`);
  }
  if (!stat.isFile()) {
    throw new Error(`Entry "${pattern}" in ${label} must be a regular file inside engine root`);
  }
  const realTarget = realpathSync(fullPath);
  const rel = relative(engineRootReal, realTarget);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error(`Entry "${pattern}" in ${label} escapes engine root`);
  }
}

function validateEntryPattern(
  pattern: string,
  engineRoot: string,
  engineRootReal: string,
  label: string,
): void {
  if (pattern.includes("**")) {
    throw new Error(`Globstar "**" is not allowed in "entry" pattern "${pattern}" in ${label}`);
  }
  if (!pattern.startsWith("!") && !GLOB_META.test(pattern)) {
    assertExistingEntryFile(engineRoot, engineRootReal, pattern, label);
  }
}

function parseBaseConfig(basePath: string): KnipConfig {
  const raw = readJsonFile(basePath, "knip.json");
  const config: KnipConfig = { ...raw };
  for (const key of ALLOWED_KEYS) {
    const value = raw[key];
    if (value === undefined) continue;
    if (!Array.isArray(value)) {
      throw new Error(`knip.json field "${key}" must be an array of strings`);
    }
    const items: string[] = [];
    for (const item of value) {
      if (typeof item !== "string") {
        throw new Error(`knip.json field "${key}" must be an array of strings`);
      }
      items.push(item);
    }
    config[key] = items;
  }
  return config;
}

function parseFragment(
  filePath: string,
  label: string,
  engineRoot: string,
  engineRootReal: string,
): Partial<Record<FragmentKey, string[]>> {
  const raw = readJsonFile(filePath, label);
  const keys = Object.keys(raw);
  if (keys.length === 0) {
    throw new Error(`${label} must declare at least one non-empty string array`);
  }
  for (const key of keys) {
    if (!ALLOWED_KEY_SET.has(key)) {
      throw new Error(`Unknown key "${key}" in ${label}`);
    }
  }
  const result: Partial<Record<FragmentKey, string[]>> = {};
  for (const key of ALLOWED_KEYS) {
    const value = raw[key];
    if (value === undefined) continue;
    if (!Array.isArray(value) || value.length === 0) {
      throw new Error(`${label} field "${key}" must be a non-empty string array`);
    }
    const localSeen = new Set<string>();
    const patterns: string[] = [];
    for (const item of value) {
      const pattern = validatePatternString(item, key, label);
      if (localSeen.has(pattern)) {
        throw new Error(`Duplicate "${key}" entry "${pattern}" in ${label}`);
      }
      localSeen.add(pattern);
      if (key === "entry") {
        validateEntryPattern(pattern, engineRoot, engineRootReal, label);
      }
      patterns.push(pattern);
    }
    result[key] = patterns;
  }
  return result;
}

function readFragmentDir(fragmentsDir: string): string[] | undefined {
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(fragmentsDir);
  } catch (error) {
    if (isErrnoCode(error, "ENOENT")) return undefined;
    throw error;
  }
  if (!stat.isDirectory()) {
    throw new Error("knip.d must be a real directory (not a symlink or file)");
  }
  return readdirSync(fragmentsDir).sort(cmp);
}

function validateFragmentFilename(fragmentsDir: string, name: string): "ignore" | "fragment" {
  const filePath = join(fragmentsDir, name);
  const stat = lstatSync(filePath);
  if (name === "README.md") {
    if (!stat.isFile()) {
      throw new Error(`Invalid entry "${name}" in knip.d: must be a regular file`);
    }
    return "ignore";
  }
  if (name.startsWith(".") || name === ".json" || !name.endsWith(".json") || !stat.isFile()) {
    throw new Error(`Invalid entry "${name}" in knip.d: only regular *.json files are allowed`);
  }
  return "fragment";
}

export function loadKnipConfig(engineRoot: string): KnipConfig {
  const config = parseBaseConfig(join(engineRoot, "knip.json"));
  const fragmentsDir = join(engineRoot, "knip.d");
  const entries = readFragmentDir(fragmentsDir);
  if (entries === undefined) return config;
  const engineRootReal = realpathSync(engineRoot);
  const seenAcross: Record<FragmentKey, Map<string, string>> = {
    entry: new Map(),
    project: new Map(),
    ignoreBinaries: new Map(),
  };
  const additions: Record<FragmentKey, string[]> = {
    entry: [],
    project: [],
    ignoreBinaries: [],
  };
  for (const name of entries) {
    if (validateFragmentFilename(fragmentsDir, name) === "ignore") continue;
    const label = `knip.d/${name}`;
    const parsed = parseFragment(join(fragmentsDir, name), label, engineRoot, engineRootReal);
    for (const key of ALLOWED_KEYS) {
      const items = parsed[key];
      if (items === undefined) continue;
      for (const item of items) {
        const prev = seenAcross[key].get(item);
        if (prev !== undefined) {
          throw new Error(`Duplicate "${key}" entry "${item}" in ${prev} and ${label}`);
        }
        seenAcross[key].set(item, label);
        additions[key].push(item);
      }
    }
  }
  for (const key of ALLOWED_KEYS) {
    if (additions[key].length === 0) continue;
    const merged = [...(config[key] ?? [])];
    const existing = new Set(merged);
    for (const item of additions[key]) {
      if (!existing.has(item)) {
        existing.add(item);
        merged.push(item);
      }
    }
    config[key] = merged;
  }
  return config;
}
