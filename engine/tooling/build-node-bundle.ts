import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { rolldown, type Plugin, type RolldownOptions } from "rolldown";

import {
  inputDigest,
  resolveBuildStamp,
  verifySourceHash,
  type BuildStamp,
} from "./build-identity.ts";

const defaultEngineRoot = fileURLToPath(new URL("..", import.meta.url)).replace(/\/$/u, "");
const USAGE = "Usage: node tooling/build-node-bundle.ts <output>";

export const BUNDLE_OPTIONS = {
  input: "src/native.ts",
  platform: "node",
  external: /^node:/u,
  transform: {
    target: "node26",
    define: { "import.meta.main": "false" },
  },
  output: {
    format: "esm",
    codeSplitting: false,
    minify: false,
    sourcemap: false,
    comments: false,
  },
} as const satisfies RolldownOptions;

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
  let stamped = false;
  return {
    name: "ao-build-stamp",
    transform: {
      filter: { id: /main\.ts$/u },
      handler(code, id) {
        if (resolve(id) !== mainPath) return null;
        let contents = code;
        const replacements: [string, string][] = [
          ["process.env.AO_BUILD_ENGINE_VERSION", JSON.stringify(engineVersion)],
          ["process.env.AO_BUILD_SOURCE_TREE", JSON.stringify(sourceTree)],
          ["process.env.COMPILED_ENGINE_SOURCE_HASH", JSON.stringify(sourceHash)],
        ];
        for (const [token, literal] of replacements) {
          if (!contents.includes(token)) {
            throw new Error(`Expected ${token} in ${id}`);
          }
          contents = contents.replaceAll(token, literal);
        }
        stamped = true;
        return { code: contents };
      },
    },
    buildEnd(error) {
      if (error === undefined && !stamped) {
        throw new Error(`Entry did not load ${mainPath} for build stamping`);
      }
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

export async function bundleSource(engineRoot: string, stamp: BuildStamp): Promise<string> {
  const { output: outputOptions, ...inputOptions } = BUNDLE_OPTIONS;
  const bundle = await rolldown({
    ...inputOptions,
    cwd: engineRoot,
    plugins: [stampPlugin(join(engineRoot, "src", "main.ts"), stamp)],
  });
  try {
    const { output } = await bundle.generate(outputOptions);
    const [chunk, extra] = output;
    if (extra !== undefined || chunk.code.length === 0) {
      throw new Error("rolldown did not produce a single non-empty bundle");
    }
    const unbundled = [...chunk.imports, ...chunk.dynamicImports].filter(
      (id) => !id.startsWith("node:"),
    );
    if (unbundled.length > 0) {
      throw new Error(`Node bundle has unbundled imports: ${unbundled.join(", ")}`);
    }
    return chunk.code;
  } finally {
    await bundle.close();
  }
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
  const text = await bundleSource(normalizedEngine, stamp);
  if (hasCheckoutPath(text, normalizedEngine)) {
    throw new Error("Node bundle contains a build machine checkout path");
  }
  if (inputDigest(normalizedEngine) !== before) {
    throw new Error("Node bundle build inputs changed; rerun the build.");
  }
  if (stamp.sourceHash !== undefined) verifySourceHash(stamp.sourceHash, normalizedEngine, env);
  const contents = Buffer.from(text, "utf8");
  const resolvedOutput = resolve(output);
  const parent = dirname(resolvedOutput);
  mkdirSync(parent, { recursive: true });
  const temp = join(parent, `.bundle-${process.pid}-${Date.now()}.tmp`);
  writeFileSync(temp, contents);
  renameSync(temp, resolvedOutput);
  const sha256 = createHash("sha256").update(contents).digest("hex");
  return {
    output: resolvedOutput,
    bytes: contents.length,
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
