import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { scratchChildEnv } from "./scratch-root.ts";

const ENGINE_INPUT_ROOTS = ["src", "tooling/guard"] as const;
export const ENGINE_INPUT_FILES = [
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "tsconfig.json",
  "tooling/cross/pnpm-lock.yaml",
  "tooling/build-identity.ts",
  "tooling/build-node-bundle.ts",
  "tooling/native-build.ts",
] as const;

const defaultEngineRoot = fileURLToPath(new URL("..", import.meta.url)).replace(/\/$/u, "");
const versionNumber = "(?:0|[1-9][0-9]{0,8})";
const versionPrerelease = "(?:-[0-9A-Za-z]{1,16}(?:\\.[0-9A-Za-z]{1,16}){0,2})?";
const versionPattern = new RegExp(
  `^${versionNumber}\\.${versionNumber}\\.${versionNumber}${versionPrerelease}$`,
  "u",
);
const gitTreePattern = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;

export function inputDigest(engineRoot = defaultEngineRoot): string {
  const files = ENGINE_INPUT_ROOTS.flatMap((root) =>
    readdirSync(join(engineRoot, root), { recursive: true, withFileTypes: true }),
  )
    .filter((entry) => entry.isFile())
    .map((entry) => relative(engineRoot, join(entry.parentPath, entry.name)).replaceAll("\\", "/"))
    .concat(ENGINE_INPUT_FILES);
  const hash = createHash("sha256");
  for (const file of files.sort()) {
    hash
      .update(file)
      .update("\0")
      .update(
        createHash("sha256")
          .update(readFileSync(join(engineRoot, file)))
          .digest(),
      );
  }
  return hash.digest("hex");
}

function commitTree(repoRoot: string, env: NodeJS.ProcessEnv): string {
  const gitEnv = scratchChildEnv(undefined, { ...env, GIT_CEILING_DIRECTORIES: dirname(repoRoot) });
  const git = spawnSync("git", ["rev-parse", "HEAD^{tree}"], {
    cwd: repoRoot,
    encoding: "utf8",
    env: gitEnv,
  });
  if (git.status === 0) return git.stdout.trim();
  throw new Error(
    `Cannot read the source tree of ${repoRoot}: ${git.error?.message ?? git.stderr.trim()}; action: correct the git checkout or set AO_BUILD_SOURCE_TREE`,
  );
}

export type BuildStamp = {
  engineVersion: string;
  sourceTree: string;
};

export function resolveBuildStamp(
  fallbackTree: string,
  engineRoot = defaultEngineRoot,
  env: NodeJS.ProcessEnv = process.env,
): BuildStamp {
  const repoRoot = dirname(engineRoot);
  const rawVersion = env.AO_BUILD_ENGINE_VERSION;
  const skillPath = join(repoRoot, "skills", "agent-orchestration", "SKILL.md");
  const frontMatter =
    /^---\r?\n([\s\S]*?)\r?\n---/u.exec(readFileSync(skillPath, "utf8"))?.[1] ?? "";
  const engineVersion =
    rawVersion ?? /^ {2}version: *"([0-9]+\.[0-9]+\.[0-9]+)"\s*$/mu.exec(frontMatter)?.[1] ?? "";
  if (!versionPattern.test(engineVersion)) {
    throw new Error(`Invalid AO_BUILD_ENGINE_VERSION: ${JSON.stringify(engineVersion)}`);
  }
  const rawTree = env.AO_BUILD_SOURCE_TREE;
  let sourceTree: string;
  if (rawTree !== undefined) {
    sourceTree = rawTree;
  } else {
    const found = lstatSync(join(repoRoot, ".git"), { throwIfNoEntry: false });
    sourceTree = found === undefined ? fallbackTree : commitTree(repoRoot, env);
  }
  if (!gitTreePattern.test(sourceTree)) {
    throw new Error(`Invalid AO_BUILD_SOURCE_TREE: ${JSON.stringify(sourceTree)}`);
  }
  return { engineVersion, sourceTree };
}
