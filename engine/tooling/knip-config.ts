import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";

const BASE_ARRAY_KEYS = ["entry", "project", "ignoreBinaries"] as const;
const GLOB_META = /[*?[\]{}()+@,|]/u;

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

function assertExistingEntryFile(
  engineRoot: string,
  engineRootReal: string,
  pattern: string,
  target: string,
  label: string,
): void {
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
  if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`Entry "${pattern}" in ${label} escapes engine root`);
  }
}

function validateEntryPattern(
  value: unknown,
  engineRoot: string,
  engineRootReal: string,
  label: string,
): string {
  if (typeof value !== "string") {
    throw new Error(`${label} field "entry" must contain only strings`);
  }
  if (value.length === 0 || value !== value.trim()) {
    throw new Error(`Invalid empty or untrimmed entry "${value}" in ${label}`);
  }
  if (value.startsWith("!")) {
    throw new Error(`Negated entry "${value}" is not allowed in ${label}`);
  }
  if (value.includes("\\")) {
    throw new Error(`Backslash is not allowed in entry "${value}" in ${label}`);
  }
  const target = value.endsWith("!") ? value.slice(0, -1) : value;
  if (target.length === 0) {
    throw new Error(`Invalid empty entry "${value}" in ${label}`);
  }
  if (target.includes("!")) {
    throw new Error(`Internal "!" is not allowed in entry "${value}" in ${label}`);
  }
  if (GLOB_META.test(target)) {
    throw new Error(`Glob/pattern characters are not allowed in entry "${value}" in ${label}`);
  }
  if (target.startsWith("/")) {
    throw new Error(`Leading slash is not allowed in entry "${value}" in ${label}`);
  }
  const segments = target.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    throw new Error(`Invalid path segment in entry "${value}" in ${label}`);
  }
  assertExistingEntryFile(engineRoot, engineRootReal, value, target, label);
  return value;
}

function parseBaseConfig(basePath: string): KnipConfig {
  const raw = readJsonFile(basePath, "knip.json");
  const config: KnipConfig = { ...raw };
  for (const key of BASE_ARRAY_KEYS) {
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
): string[] {
  const raw = readJsonFile(filePath, label);
  const keys = Object.keys(raw);
  if (keys.length === 0) {
    throw new Error(`${label} must declare a non-empty "entry" string array`);
  }
  for (const key of keys) {
    if (key !== "entry") {
      throw new Error(
        `Key "${key}" is not allowed in ${label}: fragments support "entry" only; edit engine/knip.json directly`,
      );
    }
  }
  const value = raw["entry"];
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error(`${label} field "entry" must be a non-empty string array`);
  }
  const localSeen = new Set<string>();
  const patterns: string[] = [];
  for (const item of value) {
    const pattern = validateEntryPattern(item, engineRoot, engineRootReal, label);
    if (localSeen.has(pattern)) {
      throw new Error(`Duplicate "entry" item "${pattern}" in ${label}`);
    }
    localSeen.add(pattern);
    patterns.push(pattern);
  }
  return patterns;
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
  const seenAcross = new Map<string, string>();
  const additions: string[] = [];
  for (const name of entries) {
    if (validateFragmentFilename(fragmentsDir, name) === "ignore") continue;
    const label = `knip.d/${name}`;
    const items = parseFragment(join(fragmentsDir, name), label, engineRoot, engineRootReal);
    for (const item of items) {
      const prev = seenAcross.get(item);
      if (prev !== undefined) {
        throw new Error(`Duplicate "entry" item "${item}" in ${prev} and ${label}`);
      }
      seenAcross.set(item, label);
      additions.push(item);
    }
  }
  if (additions.length > 0) {
    const merged = [...(config.entry ?? [])];
    const existing = new Set(merged);
    for (const item of additions) {
      if (!existing.has(item)) {
        existing.add(item);
        merged.push(item);
      }
    }
    config.entry = merged;
  }
  return config;
}
