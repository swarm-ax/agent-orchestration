import { spawnSync } from "node:child_process";

import { deadlines, redact } from "./git-ops.ts";

const noFetchEnv = () => ({
  ...process.env,
  GIT_HTTP_LOW_SPEED_LIMIT: "1",
  GIT_HTTP_LOW_SPEED_TIME: "60",
  GIT_TERMINAL_PROMPT: "0",
  GIT_NO_LAZY_FETCH: "1",
});

const MAX_BLOB_BYTES = 256 * 1024;
const isTestPath = (path: string) => /\.test\.[cm]?[jt]s$/u.test(path);

export const oneLine = (text: string, maxLen = 200): string =>
  redact(text).replaceAll(/\s+/gu, " ").trim().slice(0, maxLen);

export const sanitizeDisplay = (text: string): string => text.replaceAll(/[\r\n]+/gu, " ");

export function shellQuote(value: string): string {
  if (/^[\w./:-]+$/u.test(value)) return value;
  if (/[\r\n]/u.test(value)) {
    const escaped = value
      .replaceAll("\\", "\\\\")
      .replaceAll("'", "\\'")
      .replaceAll("\n", "\\n")
      .replaceAll("\r", "\\r");
    return `$'${escaped}'`;
  }
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

export type Collision = {
  file: string;
  mainPath: string | undefined;
  prPath: string | undefined;
  conflictPaths: string[];
};
export type MergeableCollision = Collision & { mainPath: string; prPath: string };

export function findCollisions(
  mainDiff: DiffSummary,
  prDiff: DiffSummary,
  isLimitFile: (path: string) => boolean,
): Collision[] {
  const cols: Collision[] = [];
  for (const [basePath, mainPath] of mainDiff.byBase) {
    const prPath = prDiff.byBase.get(basePath);
    if (prPath !== undefined) {
      const file = mainDiff.renames.get(basePath) ?? prDiff.renames.get(basePath) ?? basePath;
      if (isLimitFile(file) || isLimitFile(mainPath) || isLimitFile(prPath))
        cols.push({
          file,
          mainPath,
          prPath,
          conflictPaths: [...new Set([basePath, mainPath, prPath])],
        });
      continue;
    }
    if (prDiff.deleted.has(basePath))
      cols.push({
        file: mainPath,
        mainPath,
        prPath: undefined,
        conflictPaths: [...new Set([basePath, mainPath])],
      });
  }
  for (const [basePath, prPath] of prDiff.byBase) {
    if (mainDiff.byBase.has(basePath) || !mainDiff.deleted.has(basePath)) continue;
    cols.push({
      file: prPath,
      mainPath: undefined,
      prPath,
      conflictPaths: [...new Set([basePath, prPath])],
    });
  }
  return cols.sort((a, b) => a.file.localeCompare(b.file));
}

export type DiffSummary = {
  paths: Set<string>;
  deleted: Set<string>;
  addedTests: string[];
  renames: Map<string, string>;
  byBase: Map<string, string>;
};

export function noFetchGit(cwd: string, args: readonly string[]): string {
  const res = spawnSync("git", ["--no-replace-objects", ...args], {
    cwd,
    env: noFetchEnv(),
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    timeout: deadlines.fetchMs,
  });
  if (res.error) throw new Error(oneLine(res.error.message));
  if (res.status !== 0) {
    const detail = res.stderr || res.stdout || `git ${args[0] ?? ""} exited ${res.status}`;
    throw new Error(oneLine(detail));
  }
  return res.stdout.trim();
}

export function readBlobs(
  cwd: string,
  specs: readonly string[],
  required: ReadonlySet<string> = new Set(),
): Map<string, string> {
  const result = new Map<string, string>();
  if (specs.length === 0) return result;
  const res = spawnSync("git", ["--no-replace-objects", "cat-file", "--batch"], {
    cwd,
    input: `${specs.join("\n")}\n`,
    timeout: deadlines.fetchMs,
    maxBuffer: 32 * 1024 * 1024,
    env: noFetchEnv(),
  });
  if (res.error) throw new Error(oneLine(res.error.message));
  if (res.status !== 0)
    throw new Error(oneLine(res.stderr.toString("utf8") || `cat-file exited ${res.status}`));
  const output = res.stdout;
  let offset = 0;
  for (const spec of specs) {
    const newline = output.indexOf(10, offset);
    if (newline < 0) break;
    const header = output.subarray(offset, newline).toString("utf8");
    offset = newline + 1;
    if (header.endsWith(" missing")) {
      if (required.has(spec)) throw new Error(oneLine(`missing local blob ${spec}`));
      continue;
    }
    const [, kind, sizeText] = header.split(" ");
    const size = Number(sizeText);
    if (!Number.isSafeInteger(size) || size < 0 || offset + size > output.length) break;
    if (kind === "blob" && size <= MAX_BLOB_BYTES)
      result.set(spec, output.subarray(offset, offset + size).toString("utf8"));
    offset += size + 1;
  }
  return result;
}

export function existingBlobs(cwd: string, ref: string, paths: readonly string[]): string[] {
  if (paths.length === 0) return [];
  const specs = paths.map((path) => `${ref}:${path}`);
  const res = spawnSync("git", ["--no-replace-objects", "cat-file", "--batch-check"], {
    cwd,
    input: `${specs.join("\n")}\n`,
    encoding: "utf8",
    timeout: deadlines.fetchMs,
    maxBuffer: 16 * 1024 * 1024,
    env: noFetchEnv(),
  });
  if (res.error) throw new Error(oneLine(res.error.message));
  if (res.status !== 0)
    throw new Error(oneLine(res.stderr || `cat-file --batch-check exited ${res.status}`));
  const lines = res.stdout.split("\n");
  return paths.filter((_, index) => (lines[index] ?? "").split(" ")[1] === "blob");
}

export function parseNameStatus(raw: string): DiffSummary {
  const s: DiffSummary = {
    paths: new Set(),
    deleted: new Set(),
    addedTests: [],
    renames: new Map(),
    byBase: new Map(),
  };
  const tokens = raw.split("\0");
  for (let i = 0; i < tokens.length;) {
    const status = tokens[i++] ?? "";
    const first = tokens[i++] ?? "";
    if (status === "" || first === "") continue;
    if (status.startsWith("R") || status.startsWith("C")) {
      const dest = tokens[i++] ?? "";
      if (dest === "") continue;
      if (status.startsWith("R")) {
        s.deleted.add(first);
        s.renames.set(first, dest);
        s.byBase.set(first, dest);
      } else {
        s.byBase.set(dest, dest);
        if (isTestPath(dest)) s.addedTests.push(dest);
      }
      s.paths.add(dest);
      continue;
    }
    if (status === "D") {
      s.deleted.add(first);
      continue;
    }
    s.paths.add(first);
    s.byBase.set(first, first);
    if (status === "A" && isTestPath(first)) s.addedTests.push(first);
  }
  return s;
}

export function runMergeTree(
  cwd: string,
  mainSha: string,
  headSha: string,
  wanted: ReadonlySet<string>,
): { tree: string | undefined; conflicted: Set<string> } {
  const res = spawnSync(
    "git",
    ["--no-replace-objects", "merge-tree", "--write-tree", "--name-only", mainSha, headSha],
    {
      cwd,
      env: noFetchEnv(),
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
      timeout: deadlines.fetchMs,
    },
  );
  if (res.error) throw new Error(oneLine(res.error.message));
  if (res.status !== 0 && res.status !== 1)
    throw new Error(oneLine(res.stderr || res.stdout || `merge-tree exited ${res.status}`));
  const lines = res.stdout.split("\n");
  const tree = /^[0-9a-f]{40}$/u.test(lines[0] ?? "") ? lines[0] : undefined;
  const conflicted = new Set<string>();
  for (let i = 1; res.status === 1 && i < lines.length && lines[i] !== ""; i++) {
    const entry = lines[i] ?? "";
    if (wanted.has(entry)) conflicted.add(entry);
  }
  return { tree, conflicted };
}
