import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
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

function rewriteImportMeta(
  code: string,
  absId: string,
  rel: string,
  isEntry: boolean,
  parseSync: ParseSyncFn,
): string | null {
  if (!code.includes("import.meta")) return null;
  const { program, errors } = parseSync(absId, code);
  if (errors.length > 0) return null;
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
    const prop = metaPropertyName(value);
    if (prop !== undefined && typeof value.start === "number" && typeof value.end === "number") {
      const rep = replacementForMeta(prop, rel, isEntry);
      if (rep !== undefined) {
        state.edits.push([value.start, value.end, rep.text]);
        if (rep.needUrl) state.needUrl = true;
        if (rep.needDir) state.needDir = true;
        return;
      }
    }
    for (const child of Object.values(value)) walk(child);
  };
  walk(program);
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
  const parseSync = getParseSync(engineRoot);
  return {
    name: "ao-relative-import-meta",
    transform(code, id) {
      const absId = resolve(id);
      if (!absId.startsWith(`${engineRoot}/`)) return null;
      const rel = posix.relative(outPosix, absId.replaceAll("\\", "/"));
      const rewritten = rewriteImportMeta(code, absId, rel, absId === entryAbs, parseSync);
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

function resolveBundleDir(engineRoot: string, requested?: string): string {
  const cacheRoot = resolve(engineRoot, "node_modules/.cache");
  mkdirSync(cacheRoot, { recursive: true });
  if (requested === undefined || requested === "") {
    const dir = mkdtempSync(join(cacheRoot, "ao-test-cli-"));
    chmodSync(dir, 0o700);
    return dir;
  }
  const resolved = resolve(requested);
  if (!resolved.startsWith(`${cacheRoot}/`)) {
    throw new Error(`--out-dir must stay inside ${cacheRoot} so relative import.meta paths hold`);
  }
  mkdirSync(resolved, { recursive: true, mode: 0o700 });
  chmodSync(resolved, 0o700);
  return resolved;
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
  const outDir = resolveBundleDir(engineRoot, options?.outDir);
  try {
    const bundle = await rolldown({
      input: entryAbs,
      platform: "node",
      external: [/^node:/u],
      plugins: [relativeImportMetaPlugin(outDir, engineRoot, entryAbs)],
    });
    try {
      await bundle.write({
        dir: outDir,
        format: "esm",
        entryFileNames: "cli.mjs",
        chunkFileNames: "[name]-[hash].mjs",
        codeSplitting: true,
      });
    } finally {
      await bundle.close();
    }
    const files = readdirSync(outDir)
      .filter((name) => name.endsWith(".mjs"))
      .sort();
    for (const file of files) {
      const text = readFileSync(join(outDir, file), "utf8");
      if (hasCheckoutPath(text, engineRoot)) {
        throw new Error(`Test CLI bundle chunk leaked checkout path: ${file}`);
      }
    }
    return { outDir, entry: join(outDir, "cli.mjs"), files };
  } catch (error) {
    rmSync(outDir, { recursive: true, force: true });
    throw error;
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
