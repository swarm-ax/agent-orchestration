import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import {
  computeSourceHash,
  runGit,
  snapshotAtCommit,
  sourceInputSelectionPaths,
} from "./engine-source-hash.ts";

const ENGINE_INPUT_ROOTS = ["src", "tooling/guard"] as const;
export const ENGINE_INPUT_FILES = [
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "tsconfig.json",
  "tooling/cross/pnpm-lock.yaml",
  "tooling/build-identity.ts",
  "tooling/engine-source-hash.ts",
  "tooling/build-node-bundle.ts",
  "tooling/native-build.ts",
  "tooling/parity/scriptc-map-iter-guard.ts",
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
  const gitEnv = { ...env, GIT_CEILING_DIRECTORIES: dirname(repoRoot) };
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

export type BuildStamp =
  | { engineVersion: string; sourceTree: string; sourceHash?: never }
  | { sourceHash: string; engineVersion?: never; sourceTree?: never };

function headSourceHash(root: string): string {
  const selected = sourceInputSelectionPaths();
  const specs = ["engine", ...selected.filter((p) => !p.startsWith("engine/"))];
  const head = snapshotAtCommit(root, "HEAD", new Map(), specs, new Set(selected));
  return computeSourceHash(head).fullHash;
}

// Re-read selected inputs before publishing the output, including pins outside inputDigest.
export function verifySourceHash(expected: string, engineRoot = defaultEngineRoot): void {
  const root = dirname(engineRoot);
  const paths = runGit(root, ["ls-files", "-co", "--exclude-standard", "-z"]).split("\0");
  const files = new Map(
    paths.map((path) => [
      path,
      () => {
        const file = join(root, path);
        if (!lstatSync(file).isFile()) throw new Error(`Expected a regular source file: ${path}`);
        return readFileSync(file, "utf8");
      },
    ]),
  );
  if (computeSourceHash({ files }).fullHash !== expected)
    throw new Error(
      "Engine sources differ from AO_BUILD_SOURCE_HASH; rebuild from a clean checkout.",
    );
}

if (import.meta.main) console.log(headSourceHash(dirname(defaultEngineRoot)));

export function resolveBuildStamp(
  fallbackTree: string,
  engineRoot = defaultEngineRoot,
  env: NodeJS.ProcessEnv = process.env,
): BuildStamp {
  const repoRoot = dirname(engineRoot);
  const sourceHash = env.AO_BUILD_SOURCE_HASH;
  if (sourceHash !== undefined) {
    if (!/^[0-9a-f]{64}$/u.test(sourceHash) || sourceHash !== headSourceHash(repoRoot))
      throw new Error("Invalid AO_BUILD_SOURCE_HASH; run node tooling/build-identity.ts at HEAD.");
    verifySourceHash(sourceHash, engineRoot);
    return { sourceHash };
  }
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
