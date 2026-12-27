import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { build, type BuildOptions, type Plugin } from "esbuild";

import {
  inputDigest,
  resolveBuildStamp,
  verifySourceHash,
  type BuildStamp,
} from "./build-identity.ts";

const defaultEngineRoot = fileURLToPath(new URL("..", import.meta.url)).replace(/\/$/u, "");
const USAGE = "Usage: node tooling/build-node-bundle.ts <output>";

export const BUNDLE_OPTIONS = {
  entryPoints: ["src/native.ts"],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node26",
  external: ["node:*"],
  minify: false,
  sourcemap: false,
  legalComments: "none",
  charset: "utf8",
} as const satisfies BuildOptions;

type BundleResult = BuildStamp & {
  output: string;
  bytes: number;
  sha256: string;
  inputDigest: string;
};

function stampPlugin(
  mainPath: string,
  { engineVersion = "", sourceTree = "", sourceHash = "" }: BuildStamp,
): Plugin {
  return {
    name: "ao-build-stamp",
    setup(pluginBuild) {
      let stamped = false;
      const filter = Reflect.construct<string[], RegExp>(RegExp, ["main\\.ts$"]);
      pluginBuild.onLoad({ filter }, (args) => {
        if (resolve(args.path) !== mainPath) return undefined;
        let contents = readFileSync(args.path, "utf8");
        const replacements: [string, string][] = [
          ["process.env.AO_BUILD_ENGINE_VERSION", JSON.stringify(engineVersion)],
          ["process.env.AO_BUILD_SOURCE_TREE", JSON.stringify(sourceTree)],
          ["process.env.COMPILED_ENGINE_SOURCE_HASH", JSON.stringify(sourceHash)],
        ];
        for (const [token, literal] of replacements) {
          if (!contents.includes(token)) {
            throw new Error(`Expected ${token} in ${args.path}`);
          }
          contents = contents.replaceAll(token, literal);
        }
        stamped = true;
        return { contents, loader: "ts" };
      });
      pluginBuild.onEnd((result) => {
        if (result.errors.length === 0 && !stamped) {
          throw new Error(`Entry did not load ${mainPath} for build stamping`);
        }
      });
    },
  };
}

function containsRootPath(text: string, root: string): boolean {
  const prefix = root.replace(/\/+$/u, "");
  if (prefix === "") return false;
  const needle = `${prefix}/`;
  let offset = 0;
  for (;;) {
    const at = text.indexOf(needle, offset);
    if (at < 0) return false;
    const prev = at === 0 ? "" : (text[at - 1] ?? "");
    if (!/[0-9A-Za-z_$.}\]]/u.test(prev)) return true;
    offset = at + 1;
  }
}

export function hasCheckoutPath(text: string, engineRoot: string): boolean {
  const normalizedEngine = resolve(engineRoot);
  const repoRoot = dirname(normalizedEngine);
  return containsRootPath(text, normalizedEngine) || containsRootPath(text, repoRoot);
}

async function buildNodeBundle(
  output: string,
  engineRoot = defaultEngineRoot,
  env: NodeJS.ProcessEnv = process.env,
): Promise<BundleResult> {
  if (process.platform === "win32") {
    throw new Error("Windows is not supported; supported platforms are Linux and macOS");
  }
  const normalizedEngine = resolve(engineRoot);
  const before = inputDigest(normalizedEngine);
  const stamp = resolveBuildStamp(before, normalizedEngine, env);
  const mainPath = join(normalizedEngine, "src", "main.ts");
  const built = await build({
    ...BUNDLE_OPTIONS,
    entryPoints: [...BUNDLE_OPTIONS.entryPoints],
    external: [...BUNDLE_OPTIONS.external],
    absWorkingDir: normalizedEngine,
    write: false,
    plugins: [stampPlugin(mainPath, stamp)],
    define: {
      "import.meta.main": "false",
    },
  });
  const [file, extra] = built.outputFiles;
  if (file === undefined || extra !== undefined || file.contents.length === 0) {
    throw new Error("esbuild did not produce a single non-empty bundle");
  }
  const text = Buffer.from(file.contents).toString("utf8");
  if (hasCheckoutPath(text, normalizedEngine)) {
    throw new Error("Node bundle contains a build machine checkout path");
  }
  if (inputDigest(normalizedEngine) !== before) {
    throw new Error("Node bundle build inputs changed; rerun the build.");
  }
  if (stamp.sourceHash !== undefined) verifySourceHash(stamp.sourceHash, normalizedEngine, env);
  const resolvedOutput = resolve(output);
  const parent = dirname(resolvedOutput);
  mkdirSync(parent, { recursive: true });
  const temp = join(parent, `.bundle-${process.pid}-${Date.now()}.tmp`);
  writeFileSync(temp, file.contents);
  renameSync(temp, resolvedOutput);
  const sha256 = createHash("sha256").update(file.contents).digest("hex");
  return {
    output: resolvedOutput,
    bytes: file.contents.length,
    sha256,
    ...stamp,
    inputDigest: before,
  };
}

async function main(args: string[]): Promise<void> {
  const [output, extra] = args;
  if (output === undefined || output === "" || extra !== undefined) {
    throw new Error(USAGE);
  }
  const result = await buildNodeBundle(output);
  console.log(`node: ${result.bytes} bytes (${result.sha256})`);
}

if (import.meta.main) {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
