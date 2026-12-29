import { execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { join, posix, resolve } from "node:path";

export type FragmentLocation = {
  fragmentDir: string;
  suggestedPath: string;
};

export type HotspotAdvisory = {
  file: string;
  addedLines: number;
  fragmentDir: string;
  suggestedPath: string;
};

export type CheckHotspotAdvisoriesOptions = {
  baseRef?: string | undefined;
  includeWorkingTree?: boolean | undefined;
};

const DATA_CONFIG_EXTENSIONS = new Set([
  ".json",
  ".jsonc",
  ".yaml",
  ".yml",
  ".toml",
  ".ini",
  ".conf",
  ".txt",
]);

const DEFAULT_BASE_REFS = [
  "refs/remotes/origin/main",
  "refs/remotes/origin/master",
  "refs/heads/main",
  "refs/heads/master",
] as const;

const GIT_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_NO_LAZY_FETCH: "1",
  GIT_ALLOW_PROTOCOL: "",
};

const cmpAscii = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function normalizeRelativePosix(relPath: string): string | null {
  if (relPath.length === 0) return null;
  const slashed = relPath.replaceAll("\\", "/");
  if (slashed.startsWith("/") || slashed.endsWith("/")) return null;
  const rawSegments = slashed.split("/");
  const segments: string[] = [];
  for (const segment of rawSegments) {
    if (segment === "..") return null;
    if (segment === "" || segment === ".") continue;
    segments.push(segment);
  }
  return segments.length === 0 ? null : segments.join("/");
}

export function findSiblingFragmentDir(repoRoot: string, relPath: string): FragmentLocation | null {
  const normalized = normalizeRelativePosix(relPath);
  if (normalized === null) return null;
  const ext = posix.extname(normalized);
  if (!DATA_CONFIG_EXTENSIONS.has(ext.toLowerCase())) return null;
  const stem = posix.basename(normalized, ext);
  if (stem.length === 0) return null;
  const dir = posix.dirname(normalized);
  const parentPath = dir === "." ? repoRoot : join(repoRoot, ...dir.split("/"));
  let entries;
  try {
    entries = readdirSync(parentPath, { withFileTypes: true });
  } catch {
    return null;
  }
  const matches: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    if (!entry.name.endsWith(".d")) continue;
    const dStem = entry.name.slice(0, -2);
    if (dStem.length === 0) continue;
    if (stem === dStem || stem.endsWith(`-${dStem}`) || stem.endsWith(`_${dStem}`)) {
      matches.push(entry.name);
    }
  }
  if (matches.length === 0) return null;
  matches.sort((a, b) => {
    const aExact = a.slice(0, -2) === stem ? 0 : 1;
    const bExact = b.slice(0, -2) === stem ? 0 : 1;
    return aExact !== bExact ? aExact - bExact : cmpAscii(a, b);
  });
  const chosen = matches[0];
  if (chosen === undefined) return null;
  const fragmentDir = dir === "." ? chosen : posix.join(dir, chosen);
  return {
    fragmentDir,
    suggestedPath: posix.join(fragmentDir, `<slug>${ext}`),
  };
}

function runGit(repoRoot: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd: repoRoot,
    env: GIT_ENV,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    stdio: ["ignore", "pipe", "ignore"],
  });
}

function refExists(repoRoot: string, ref: string): boolean {
  try {
    runGit(repoRoot, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
    return true;
  } catch {
    return false;
  }
}

function resolveBaseRef(repoRoot: string, explicitBaseRef?: string): string | null {
  if (explicitBaseRef !== undefined) {
    return explicitBaseRef.length > 0 && refExists(repoRoot, explicitBaseRef)
      ? explicitBaseRef
      : null;
  }
  for (const candidate of DEFAULT_BASE_REFS) {
    if (refExists(repoRoot, candidate)) return candidate;
  }
  return null;
}

function parseNumstatAdditions(output: string): Array<{ file: string; addedLines: number }> {
  const results: Array<{ file: string; addedLines: number }> = [];
  for (const record of output.split("\0")) {
    if (record.length === 0) continue;
    const firstTab = record.indexOf("\t");
    if (firstTab < 0) continue;
    const secondTab = record.indexOf("\t", firstTab + 1);
    if (secondTab < 0) continue;
    const addedRaw = record.slice(0, firstTab);
    const deletedRaw = record.slice(firstTab + 1, secondTab);
    if (!/^\d+$/u.test(addedRaw) || !/^\d+$/u.test(deletedRaw)) continue;
    const addedLines = Number(addedRaw);
    const deletedLines = Number(deletedRaw);
    if (addedLines <= deletedLines) continue;
    const file = record.slice(secondTab + 1);
    if (file.length === 0) continue;
    results.push({ file, addedLines });
  }
  return results;
}

export function checkHotspotAdvisories(
  repoRoot: string,
  options: CheckHotspotAdvisoriesOptions = {},
): HotspotAdvisory[] {
  try {
    const baseRef = resolveBaseRef(repoRoot, options.baseRef);
    if (baseRef === null) return [];
    const mergeBase = runGit(repoRoot, ["merge-base", baseRef, "HEAD"]).trim();
    if (mergeBase.length === 0) return [];
    const diffArgs =
      options.includeWorkingTree === false
        ? ["diff", "--numstat", "--no-renames", "-z", mergeBase, "HEAD"]
        : ["diff", "--numstat", "--no-renames", "-z", mergeBase];
    const diffOutput = runGit(repoRoot, diffArgs);
    const advisories: HotspotAdvisory[] = [];
    for (const { file, addedLines } of parseNumstatAdditions(diffOutput)) {
      const location = findSiblingFragmentDir(repoRoot, file);
      if (location === null) continue;
      advisories.push({
        file,
        addedLines,
        fragmentDir: location.fragmentDir,
        suggestedPath: location.suggestedPath,
      });
    }
    advisories.sort((a, b) => cmpAscii(a.file, b.file));
    return advisories;
  } catch {
    return [];
  }
}

function parseCliRepoRoot(argv: string[]): string {
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--repo-root") {
      const value = argv[i + 1];
      if (value !== undefined && value.length > 0) return resolve(value);
    }
  }
  return resolve(import.meta.dirname, "../..");
}

if (import.meta.main) {
  try {
    const repoRoot = parseCliRepoRoot(process.argv.slice(2));
    for (const advisory of checkHotspotAdvisories(repoRoot)) {
      console.log(
        `advisory: ${advisory.file} adds ${advisory.addedLines} line(s); prefer a per-PR fragment at ${advisory.suggestedPath} instead of editing the shared file`,
      );
    }
  } catch {
    process.exitCode = 0;
  }
  process.exitCode = 0;
}
