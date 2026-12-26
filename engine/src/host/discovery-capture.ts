import { isAbsolute, resolve } from "node:path";

import { probeOf } from "../commands/board/tick-pools.ts";
import { assetsPath, type YamlMap } from "../core/entry.ts";
import { pythonRegex } from "../parity/regex.ts";
import { catalogModels, loadCatalog } from "../reviewer-selection/catalog.ts";
import { skillFile } from "../skill-dir.ts";
import type { DiscoveryEnv } from "./discovery-guard.ts";
import { exportPath, profileFor, readExport } from "./discovery-live.ts";
import { captureProcess } from "./discovery-process.ts";

const EXECUTABLE = pythonRegex(String.raw`^[A-Za-z0-9_][A-Za-z0-9_.-]*\Z`);

export { MAX_DISCOVERY_BYTES } from "./discovery-process.ts";
type Capture = {
  harness: string;
  env: DiscoveryEnv;
  cwd: string;
  assets: YamlMap | undefined;
  assetsArg: string | undefined;
};

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function hookResponse(text: string): string {
  const decoded: unknown = JSON.parse(text);
  const result = record(decoded);
  if (result?.isError === true) return "";
  if (Array.isArray(result?.providers)) return text;
  const structured = record(result?.structuredContent);
  if (Array.isArray(structured?.providers)) return JSON.stringify(structured);
  const blocks: unknown = result?.content ?? decoded;
  if (Array.isArray(blocks) && blocks.length === 1) {
    const block = record(blocks[0]);
    if (block?.type === "text" && typeof block.text === "string") return block.text;
  }
  return typeof decoded === "string" ? decoded : "";
}

function captureCommand(argv: string[], { env, cwd }: Capture): string | undefined {
  const [file, ...args] = argv;
  if (file === undefined || (!isAbsolute(file) && !EXECUTABLE.test(file))) return undefined;
  const childEnv = {
    PATH: env.PATH,
    HOME: env.HOME,
    XDG_CONFIG_HOME: env.XDG_CONFIG_HOME,
    XDG_CACHE_HOME: env.XDG_CACHE_HOME,
    XDG_STATE_HOME: env.XDG_STATE_HOME,
    CODEX_HOME: env.CODEX_HOME,
  };
  return captureProcess(file, args, { cwd, env: { ...childEnv } });
}

function codexModels(text: string): string[] {
  const rows = record(JSON.parse(text))?.models;
  if (!Array.isArray(rows)) return [];
  return rows.flatMap((row: unknown) => {
    const model = record(row);
    return typeof model?.slug === "string" &&
      (model.visibility === undefined || model.visibility === "list")
      ? [model.slug]
      : [];
  });
}

const singlePool = (id: string, models: string[]): string =>
  JSON.stringify({ providers: [{ providerInstanceId: id, canRunChildTask: true, models }] });

function profileModels(family: string, opts: Capture): string[] {
  const { env, cwd, assetsArg } = opts;
  const path =
    assetsArg === undefined
      ? assetsPath(env, env.HOME ?? "")
      : resolve(
          cwd,
          assetsArg.startsWith("~/") ? resolve(env.HOME ?? cwd, assetsArg.slice(2)) : assetsArg,
        );
  return catalogModels(loadCatalog(skillFile("catalog.yaml"), path)).flatMap((model) => {
    const id = model.get("id");
    return model.get("family") === family && typeof id === "string" ? [id] : [];
  });
}

function configuredCapture(command: unknown, opts: Capture): string | undefined {
  if (!Array.isArray(command)) return undefined;
  const argv: string[] = [];
  for (const arg of command) {
    if (typeof arg !== "string") return undefined;
    argv.push(arg);
  }
  return captureCommand(argv, opts);
}

function activePools(assets: YamlMap | undefined, kind: string): string[] {
  const rows = assets?.get("providers");
  if (!Array.isArray(rows)) return [];
  const pools = rows.flatMap((row) => {
    const id = row instanceof Map ? row.get("id") : undefined;
    return row instanceof Map && typeof id === "string" && probeOf(row, id)?.get("kind") === kind
      ? [id]
      : [];
  });
  return pools;
}
function localCodexPool(assets: YamlMap | undefined) {
  const pools = activePools(assets, "codex");
  return pools.includes("codex") || pools.length === 0
    ? "codex"
    : pools.length === 1
      ? pools[0]
      : undefined;
}

type CaptureResult = { source: "cli" | "declared" | "harness"; text: string } | undefined;
function inferredProfile(opts: Capture): CaptureResult {
  const pools = activePools(opts.assets, opts.harness);
  if (opts.harness === "gemini" && pools.length === 0)
    pools.push(...activePools(opts.assets, "antigravity"));
  if (pools.length !== 1 || pools[0] === undefined) return;
  const models = profileModels(opts.harness === "claude" ? "anthropic" : "google", opts);
  if (models.length) return { source: "declared", text: singlePool(pools[0], models) };
  return undefined;
}
function captureProfile(opts: Capture, profile: YamlMap | undefined): CaptureResult {
  if (!profile && ["claude", "antigravity", "gemini"].includes(opts.harness))
    return inferredProfile(opts);
  const configured = profile?.get("providers");
  const pool =
    configured instanceof Map && configured.size === 1 ? [...configured.keys()][0] : undefined;
  const codexPool =
    opts.harness !== "codex"
      ? undefined
      : configured === undefined
        ? localCodexPool(opts.assets)
        : pool;
  if (codexPool !== undefined) {
    const text = captureCommand(["codex", "debug", "models"], opts);
    const models = text === undefined ? [] : codexModels(text);
    if (models.length > 0) return { source: "cli", text: singlePool(codexPool, models) };
  }
  const family = profile?.get("discovery_profile");
  if (pool !== undefined && typeof family === "string") {
    const models = profileModels(family, opts);
    if (models.length > 0) return { source: "declared", text: singlePool(pool, models) };
  }
  return undefined;
}

export function captureDiscovery(opts: Capture): CaptureResult {
  if (opts.env.AO_OFFLINE === "1" || opts.env.AO_ENGINE === "python") return undefined;
  try {
    const profile = profileFor(opts.assets, opts.harness);
    const path = exportPath(opts.env);
    if (path !== undefined) {
      const text = readExport(path, opts.cwd);
      return text === undefined ? undefined : { source: "harness", text };
    }
    const command = profile?.get("discovery_command");
    if (command !== undefined) {
      const text = configuredCapture(command, opts);
      return text === undefined ? undefined : { source: "cli", text };
    }
    return captureProfile(opts, profile);
  } catch {
    return undefined;
  }
}
