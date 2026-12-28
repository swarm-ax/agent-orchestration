import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, posix, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { rolldown, type Plugin } from "rolldown";

type AstNode = { type: string; start?: number; end?: number; [key: string]: unknown };
type ParseSyncFn = (file: string, src: string) => { program: AstNode; errors: readonly unknown[] };

const DEFAULT_ENGINE_ROOT = fileURLToPath(new URL("..", import.meta.url)).replace(/\/$/u, "");
const META_FILE_URL_FN = "__aoMetaFileURLToPath";
const META_DIRNAME_FN = "__aoMetaDirname";
const DIRECT_META_PROPS = new Set(["url", "filename", "dirname", "main"]);

let cachedParseSync: ParseSyncFn | undefined;

function getParseSync(engineRoot: string): ParseSyncFn {
  if (cachedParseSync !== undefined) return cachedParseSync;
  const knipPkg = realpathSync(join(engineRoot, "node_modules/knip/package.json"));
  const mod = createRequire(knipPkg)("oxc-parser") as { parseSync: ParseSyncFn };
  cachedParseSync = mod.parseSync;
  return mod.parseSync;
}

const isNode = (value: unknown): value is AstNode =>
  typeof value === "object" && value !== null && typeof (value as AstNode).type === "string";

function metaPropertyName(node: AstNode): string | undefined {
  if (node.type !== "MemberExpression" || node.computed !== false) return undefined;
  if (!isNode(node.object) || node.object.type !== "MetaProperty") return undefined;
  if (!isNode(node.property) || node.property.type !== "Identifier") return undefined;
  return typeof node.property.name === "string" ? node.property.name : undefined;
}

function replacementForMeta(
  name: string,
  rel: string,
  isEntry: boolean,
): { text: string; needUrl: boolean; needDir: boolean } | undefined {
  const relLit = JSON.stringify(rel);
  if (name === "url") {
    return { text: `new URL(${relLit}, import.meta.url).href`, needUrl: false, needDir: false };
  }
  if (name === "filename") {
    return {
      text: `${META_FILE_URL_FN}(new URL(${relLit}, import.meta.url))`,
      needUrl: true,
      needDir: false,
    };
  }
  if (name === "dirname") {
    return {
      text: `${META_DIRNAME_FN}(${META_FILE_URL_FN}(new URL(${relLit}, import.meta.url)))`,
      needUrl: true,
      needDir: true,
    };
  }
  if (name === "main" && !isEntry) {
    return { text: "false", needUrl: false, needDir: false };
  }
  return undefined;
}

function collectMetaEdits(
  program: AstNode,
  absId: string,
  rel: string,
  isEntry: boolean,
): { edits: [number, number, string][]; needUrl: boolean; needDir: boolean } {
  const state = {
    edits: [] as [number, number, string][],
    needUrl: false,
    needDir: false,
  };
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value as unknown[]) walk(item);
      return;
    }
    if (!isNode(value)) return;
    if (value.type === "MetaProperty") {
      throw new Error(`Unsupported dynamic or aliased import.meta access in ${absId}`);
    }
    const prop = metaPropertyName(value);
    if (prop !== undefined) {
      if (!DIRECT_META_PROPS.has(prop)) {
        throw new Error(`Unsupported import.meta.${prop} access in ${absId}`);
      }
      if (typeof value.start === "number" && typeof value.end === "number") {
        const rep = replacementForMeta(prop, rel, isEntry);
        if (rep !== undefined) {
          state.edits.push([value.start, value.end, rep.text]);
          if (rep.needUrl) state.needUrl = true;
          if (rep.needDir) state.needDir = true;
        }
      }
      return;
    }
    for (const child of Object.values(value)) walk(child);
  };
  walk(program);
  return state;
}

export function rewriteImportMeta(
  code: string,
  absId: string,
  rel: string,
  isEntry: boolean,
  engineRoot = DEFAULT_ENGINE_ROOT,
): string | null {
  if (!code.includes("import") || !code.includes("meta")) return null;
  const parseSync = getParseSync(resolve(engineRoot));
  const { program, errors } = parseSync(absId, code);
  if (errors.length > 0) {
    throw new Error(`Failed to parse ${absId} while rewriting import.meta`);
  }
  const state = collectMetaEdits(program, absId, rel, isEntry);
  if (state.edits.length === 0) return null;
  state.edits.sort((a, b) => b[0] - a[0]);
  let rewritten = code;
  for (const [start, end, text] of state.edits) {
    rewritten = rewritten.slice(0, start) + text + rewritten.slice(end);
  }
  let prefix = "";
  if (state.needUrl) prefix += `import { fileURLToPath as ${META_FILE_URL_FN} } from "node:url";\n`;
  if (state.needDir) prefix += `import { dirname as ${META_DIRNAME_FN} } from "node:path";\n`;
  return prefix + rewritten;
}

function relativeImportMetaPlugin(outDir: string, engineRoot: string, entryAbs: string): Plugin {
  const outPosix = outDir.replaceAll("\\", "/");
  return {
    name: "ao-relative-import-meta",
    transform(code, id) {
      const absId = resolve(id);
      if (!absId.startsWith(`${engineRoot}/`)) return null;
      const rel = posix.relative(outPosix, absId.replaceAll("\\", "/"));
      const rewritten = rewriteImportMeta(code, absId, rel, absId === entryAbs, engineRoot);
      return rewritten === null ? null : { code: rewritten };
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

function validateRequestedDir(cacheRoot: string, requested: string): string {
  const resolved = resolve(requested);
  if (!resolved.startsWith(`${cacheRoot}/`)) {
    throw new Error(`--out-dir must stay inside ${cacheRoot} so relative import.meta paths hold`);
  }
  if (existsSync(resolved)) {
    if (!statSync(resolved).isDirectory() || readdirSync(resolved).length > 0) {
      throw new Error(`--out-dir must be empty or not yet exist: ${resolved}`);
    }
  }
  return resolved;
}

function publishStagedChunks(
  stageDir: string,
  targetDir: string,
  chunks: readonly { fileName: string }[],
): void {
  mkdirSync(dirname(targetDir), { recursive: true });
  let createdTarget = false;
  try {
    mkdirSync(targetDir, { mode: 0o700 });
    createdTarget = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    if (!statSync(targetDir).isDirectory() || readdirSync(targetDir).length > 0) {
      throw new Error(`--out-dir must be empty or not yet exist: ${targetDir}`, { cause: error });
    }
  }
  chmodSync(targetDir, 0o700);
  const linkedFiles: string[] = [];
  try {
    for (const chunk of chunks) {
      const dst = join(targetDir, chunk.fileName);
      linkSync(join(stageDir, chunk.fileName), dst);
      linkedFiles.push(dst);
    }
  } catch (error) {
    for (const file of linkedFiles) rmSync(file, { force: true });
    if (createdTarget) {
      try {
        rmdirSync(targetDir);
      } catch (cleanupError) {
        const code = (cleanupError as NodeJS.ErrnoException).code;
        if (code !== "ENOTEMPTY" && code !== "EEXIST" && code !== "ENOENT") throw cleanupError;
      }
    }
    throw error;
  }
}

export interface TestCliBundle {
  readonly outDir: string;
  readonly entry: string;
  readonly files: readonly string[];
}

export async function buildTestCliBundle(options?: {
  engineRoot?: string | undefined;
  outDir?: string | undefined;
}): Promise<TestCliBundle> {
  if (process.platform === "win32") {
    throw new Error("Windows is not supported; supported platforms are Linux and macOS");
  }
  const engineRoot = resolve(options?.engineRoot ?? DEFAULT_ENGINE_ROOT);
  const entryAbs = resolve(engineRoot, "src/cli.ts");
  const cacheRoot = resolve(engineRoot, "node_modules/.cache");
  mkdirSync(cacheRoot, { recursive: true });
  const requested =
    options?.outDir !== undefined && options.outDir !== ""
      ? validateRequestedDir(cacheRoot, options.outDir)
      : undefined;
  const stageDir = mkdtempSync(
    join(cacheRoot, requested === undefined ? "ao-test-cli-" : ".ao-test-cli-stage-"),
  );
  chmodSync(stageDir, 0o700);
  const finalDir = requested ?? stageDir;
  let keepStage = false;
  try {
    const bundle = await rolldown({
      input: entryAbs,
      platform: "node",
      external: [/^node:/u],
      plugins: [relativeImportMetaPlugin(finalDir, engineRoot, entryAbs)],
    });
    let outputs: readonly { fileName: string; code: string }[];
    try {
      const generated = await bundle.generate({
        format: "esm",
        entryFileNames: "cli.mjs",
        chunkFileNames: "[name]-[hash].mjs",
        codeSplitting: true,
      });
      outputs = generated.output
        .filter((item): item is Extract<typeof item, { type: "chunk" }> => item.type === "chunk")
        .map((chunk) => ({ fileName: chunk.fileName, code: chunk.code }));
    } finally {
      await bundle.close();
    }
    for (const chunk of outputs) {
      if (hasCheckoutPath(chunk.code, engineRoot)) {
        throw new Error(`Test CLI bundle chunk leaked checkout path: ${chunk.fileName}`);
      }
    }
    for (const chunk of outputs) {
      writeFileSync(join(stageDir, chunk.fileName), chunk.code, { encoding: "utf8", flag: "wx" });
    }
    if (requested !== undefined) {
      publishStagedChunks(stageDir, requested, outputs);
    } else {
      keepStage = true;
    }
    const files = outputs.map((chunk) => chunk.fileName).sort();
    return { outDir: finalDir, entry: join(finalDir, "cli.mjs"), files };
  } finally {
    if (!keepStage) rmSync(stageDir, { recursive: true, force: true });
  }
}

async function main(argv: readonly string[]): Promise<void> {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      "out-dir": { type: "string" },
      "print-entry": { type: "boolean" },
    },
  });
  const built = await buildTestCliBundle({ outDir: values["out-dir"] });
  if (values["print-entry"] === true) {
    process.stdout.write(`${built.entry}\n`);
  } else {
    console.log(`test-cli-bundle: ${built.entry} (${built.files.length} chunks)`);
  }
}

if (import.meta.main) {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
