import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const engine = fileURLToPath(new URL("..", import.meta.url));
const repo = resolve(engine, "..");

function git(args: string[], root: string): string[] {
  const result = spawnSync("git", ["-C", root, ...args], { encoding: "utf8" });
  if (result.status !== 0) throw new Error(`git ${args[0]} failed: ${result.stderr.trim()}`);
  return result.stdout.split("\0").filter(Boolean);
}

export function addedProcessTests(base: string, root = repo): string[] {
  if (base === "" || base.startsWith("-"))
    throw new Error("Set CANDIDATE_BASE to a valid git revision.");
  const mergeBase = git(["merge-base", base, "HEAD"], root)[0]?.trim();
  if (mergeBase === undefined || mergeBase === "") throw new Error("Cannot determine merge base.");
  const files = new Set([
    ...git(
      ["diff", "--no-renames", "--diff-filter=A", "--name-only", "-z", mergeBase, "--", "engine"],
      root,
    ),
    ...git(["ls-files", "--others", "--exclude-standard", "-z", "--", "engine"], root),
  ]);
  return [...files]
    .filter((file) => file.endsWith(".process.test.ts") && existsSync(join(root, file)))
    .sort();
}

export function checkProcessTests(files: readonly string[]): number {
  if (files.length === 0) return 0;
  const result = spawnSync(
    process.execPath,
    [
      join(engine, "node_modules/oxlint/bin/oxlint"),
      "--deny-warnings",
      "-c",
      join(engine, "tooling/empty-process-rule.json"),
      ...files.map((file) => (isAbsolute(file) ? file : join(repo, file))),
    ],
    { cwd: engine, encoding: "utf8" },
  );
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  if (result.error) throw result.error;
  return result.status ?? 1;
}

export function runEmptyProcessGuard(files?: readonly string[]): number {
  try {
    if (files !== undefined)
      return checkProcessTests(
        files.filter((file) => file.endsWith(".process.test.ts")).map((file) => resolve(file)),
      );
    const configuredBase = process.env.CANDIDATE_BASE?.trim() ?? "";
    return checkProcessTests(
      addedProcessTests(configuredBase === "" ? "origin/main" : configuredBase),
    );
  } catch (error) {
    console.error(
      `empty-process: ${String(error)}\naction: set CANDIDATE_BASE to the candidate's base commit and rerun pnpm --dir engine run lint.`,
    );
    return 1;
  }
}

if (import.meta.main) process.exitCode = runEmptyProcessGuard();
