import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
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
import { parseAst } from "./engine-source-hash.ts";
import { registration } from "./native-build-exchange.ts";

const defaultEngineRoot = fileURLToPath(new URL("..", import.meta.url)).replace(/\/$/u, "");
const USAGE = "Usage: node tooling/build-node-bundle.ts <output>";

export const BUNDLE_OPTIONS = {
  input: "src/cli.ts",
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

type AstNode = { type: string; [key: string]: unknown };

const isNode = (value: unknown): value is AstNode =>
  typeof value === "object" && value !== null && typeof (value as AstNode).type === "string";

function collectNodes(program: AstNode): AstNode[] {
  const nodes: AstNode[] = [];
  const pending: unknown[] = [program];
  while (pending.length > 0) {
    const value = pending.pop();
    if (Array.isArray(value)) {
      for (const item of value as unknown[]) pending.push(item);
    } else if (isNode(value)) {
      nodes.push(value);
      pending.push(...Object.values(value));
    }
  }
  return nodes;
}

function unwrapExpression(node: unknown): unknown {
  let current = node;
  while (isNode(current)) {
    if (current.type === "ParenthesizedExpression" || current.type === "ChainExpression") {
      current = current.expression;
    } else if (current.type === "SequenceExpression") {
      current = (current.expressions as unknown[]).at(-1);
    } else {
      break;
    }
  }
  return current;
}

function staticText(node: unknown): string | undefined {
  if (!isNode(node)) return undefined;
  if (node.type === "Identifier") return node.name as string;
  if (node.type === "Literal" && typeof node.value === "string") return node.value;
  if (node.type === "TemplateElement") return (node.value as { cooked?: string }).cooked;
  return undefined;
}

function plainMember(node: unknown): { object: unknown; name: string | undefined } | undefined {
  if (!isNode(node) || node.type !== "MemberExpression") return undefined;
  if (node.computed === true || node.optional === true) return undefined;
  return { object: node.object, name: staticText(node.property) };
}

function envName(node: AstNode): string | undefined {
  const variable = plainMember(node);
  const env = plainMember(variable?.object);
  if (env?.name !== "env" || !isNode(env.object) || env.object.type !== "Identifier") {
    return undefined;
  }
  return env.object.name === "process" ? variable?.name : undefined;
}

function stampSource(code: string, id: string, values: ReadonlyMap<string, string>): string {
  const edits = collectNodes(parseAst(code, id).program)
    .map((node) => ({
      name: envName(node) ?? "",
      start: node.start as number,
      end: node.end as number,
    }))
    .filter(({ name }) => values.has(name))
    .sort((a, b) => b.start - a.start);
  let stamped = code;
  for (const { name, start, end } of edits) {
    stamped = stamped.slice(0, start) + JSON.stringify(values.get(name)) + stamped.slice(end);
  }
  for (const name of values.keys()) {
    if (!edits.some((edit) => edit.name === name)) {
      throw new Error(`Expected process.env.${name} in ${id}`);
    }
  }
  for (const node of collectNodes(parseAst(stamped, id).program)) {
    const name = staticText(node);
    if (name !== undefined && values.has(name)) {
      throw new Error(`Unstamped reference to ${name} in ${id}`);
    }
  }
  return stamped;
}

function stampPlugin(
  mainPath: string,
  { engineVersion = "", sourceTree = "", sourceHash = "" }: BuildStamp,
): Plugin {
  const values = new Map([
    ["AO_BUILD_ENGINE_VERSION", engineVersion],
    ["AO_BUILD_SOURCE_TREE", sourceTree],
    ["COMPILED_ENGINE_SOURCE_HASH", sourceHash],
  ]);
  let stamped = false;
  return {
    name: "ao-build-stamp",
    transform: {
      filter: { id: /build-stamp\.ts$/u },
      handler(code, id) {
        if (realpathSync(id) !== mainPath) return null;
        const contents = stampSource(code, id, values);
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

// Files the skill does not ship, carried in the module that reads them in a checkout.
const EMBEDS = [
  {
    module: "bridge-script.ts",
    name: "EMBEDDED",
    file: "bridge.py",
    value: (bytes: Buffer) => bytes.toString("utf8"),
  },
  {
    module: "daemon-http.ts",
    name: "EMBEDDED_SCHEMA_HASH",
    file: "contracts/wire-v1.json",
    value: (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex"),
  },
] as const;

function embedPlugin(root: string, { module, name, file, value }: (typeof EMBEDS)[number]): Plugin {
  const marker = `const ${name}: string = "";`;
  let embedded = false;
  return {
    name: `ao-embed-${name}`,
    transform: {
      filter: { id: new RegExp(`${module.replace(".", "\\.")}$`, "u") },
      handler(code) {
        if (!code.includes(marker)) throw new Error(`Missing the ${file} marker`);
        embedded = true;
        const text = JSON.stringify(value(readFileSync(join(root, file))));
        return { code: code.replace(marker, () => `const ${name}: string = ${text};`) };
      },
    },
    buildEnd(error) {
      if (error === undefined && !embedded) throw new Error(`The bundle did not load ${file}`);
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

const LOADER_NAMES: ReadonlySet<string | undefined> = new Set([
  "createRequire",
  "getBuiltinModule",
]);

function isBundledTarget(node: unknown): boolean {
  if (!isNode(node) || node.type !== "Literal") return false;
  const name = staticText(node);
  return name?.startsWith("node:") === true && name !== "node:module";
}

function propertyName(node: unknown): string | undefined {
  const property = unwrapExpression(node);
  if (!isNode(property) || property.type !== "TemplateLiteral") return staticText(property);
  const [quasi, extra] = property.quasis as unknown[];
  return extra === undefined ? staticText(quasi) : undefined;
}

function isModuleLoad(node: AstNode): boolean {
  switch (node.type) {
    case "ImportExpression":
    case "ImportDeclaration":
    case "ExportAllDeclaration":
      return !isBundledTarget(node.source);
    case "ExportNamedDeclaration":
      return isNode(node.source) && !isBundledTarget(node.source);
    case "CallExpression":
      return staticText(unwrapExpression(node.callee)) === "require";
    case "MemberExpression":
      return propertyName(node.property) === "require";
    case "ObjectPattern":
      return (node.properties as AstNode[]).some(({ key }) => propertyName(key) === "require");
    default:
      return LOADER_NAMES.has(staticText(node));
  }
}

function assertSelfContained(text: string): void {
  for (const node of collectNodes(parseAst(text, "bundle.mjs").program)) {
    if (!isModuleLoad(node)) continue;
    const source = text.slice(node.start as number, node.end as number).slice(0, 200);
    throw new Error(`Node bundle has an unbundled module load: ${source}`);
  }
}

export async function bundleSource(
  engineRoot: string,
  stamp: BuildStamp,
  helpers = "",
): Promise<string> {
  const { output: outputOptions, ...inputOptions } = BUNDLE_OPTIONS;
  const realRoot = realpathSync(engineRoot);
  const bundle = await rolldown({
    ...inputOptions,
    cwd: realRoot,
    plugins: [
      {
        name: "ao-exchange",
        transform: {
          filter: { id: /atomic-exchange\.ts$/u },
          handler(code) {
            return code + "\n" + helpers;
          },
        },
      },
      stampPlugin(realpathSync(join(realRoot, "src", "build-stamp.ts")), stamp),
      ...EMBEDS.filter(({ module }) => existsSync(join(realRoot, "src", module))).map((embed) =>
        embedPlugin(realRoot, embed),
      ),
    ],
  });
  let text: string;
  try {
    const { output } = await bundle.generate(outputOptions);
    const [chunk, extra] = output;
    if (extra !== undefined || chunk.code.length === 0) {
      throw new Error("rolldown did not produce a single non-empty bundle");
    }
    text = chunk.code;
  } finally {
    await bundle.close();
  }
  assertSelfContained(text);
  if (hasCheckoutPath(text, engineRoot) || hasCheckoutPath(text, realRoot)) {
    throw new Error("Node bundle contains a build machine checkout path");
  }
  return text;
}

function writeAtomic(output: string, contents: Buffer): void {
  const parent = dirname(output);
  mkdirSync(parent, { recursive: true });
  const temp = join(parent, `.bundle-${process.pid}-${Date.now()}.tmp`);
  try {
    writeFileSync(temp, contents);
    renameSync(temp, output);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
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
  const text = await bundleSource(
    normalizedEngine,
    stamp,
    registration("x64") + registration("arm64"),
  );
  if (inputDigest(normalizedEngine) !== before) {
    throw new Error("Node bundle build inputs changed; rerun the build.");
  }
  if (stamp.sourceHash !== undefined) verifySourceHash(stamp.sourceHash, normalizedEngine, env);
  const contents = Buffer.from(text, "utf8");
  const resolvedOutput = resolve(output);
  writeAtomic(resolvedOutput, contents);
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
