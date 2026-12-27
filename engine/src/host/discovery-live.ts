import * as fs from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

import { preference, type YamlMap } from "../core/entry.ts";
import { pythonRegex } from "../parity/regex.ts";
import { skillFile } from "../skill-dir.ts";
import type { DiscoveryEnv } from "./discovery-guard.ts";
import {
  assetsProvidersHash,
  detectDiscoveryHarness,
  discoveryCachePath,
  discoveryRejectionPath,
  isDiscoveryCacheFresh,
  readDiscoveryCache,
  trimOpt,
  writeDiscoveryText,
  type DiscoveryCache,
} from "./discovery.ts";

export function profileFor(assets: YamlMap | undefined, h: string): YamlMap | undefined {
  const rows = assets?.get("harnesses");
  const row = rows instanceof Map ? rows.get(h) : undefined;
  return row instanceof Map ? row : undefined;
}
export function exportPath(env: DiscoveryEnv): string | undefined {
  const path = env.AO_HARNESS_DISCOVERY_FILE?.trim() ?? "";
  return path === "" ? undefined : path;
}
export function readExport(path: string, cwd: string): string | undefined {
  const full = resolve(cwd, path);
  const limit = 1 << 20;
  let fd: number | undefined;
  try {
    const info = fs.lstatSync(full);
    if (!info.isFile() || info.size > limit) return;
    fd = fs.openSync(
      full,
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
    );
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > limit) return;
    const bytes = fs.readFileSync(fd);
    if (bytes.length <= limit) return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return undefined;
  } catch {
    return;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function registered(path: string): boolean {
  try {
    const cfg = JSON.parse(readExport(path, ".") ?? "{}") as {
      hooks?: { PostToolUse?: unknown };
      PostToolUse?: unknown;
    };
    const groups = cfg.hooks?.PostToolUse ?? cfg.PostToolUse;
    if (!Array.isArray(groups)) return false;
    for (const group of groups as ({ hooks?: unknown } | null)[]) {
      const entries = group?.hooks ?? [group];
      if (
        Array.isArray(entries) &&
        entries.some(
          (entry: { command?: unknown } | null) =>
            typeof entry?.command === "string" &&
            pythonRegex(
              String.raw`(?:^|\s)discover\s+--hook(?:\s|$)|discovery-post-tool-use\.ts`,
            ).test(entry.command),
        )
      )
        return true;
    }
  } catch {
    return false;
  }
  return false;
}
export function hasDiscoveryHook(env: DiscoveryEnv): boolean {
  const home = trimOpt(env.HOME);
  const codexHome =
    trimOpt(env.CODEX_HOME) ?? (home === undefined ? undefined : join(home, ".codex"));
  if (codexHome !== undefined && registered(join(codexHome, "hooks.json"))) return true;
  return (
    home !== undefined &&
    [
      join(trimOpt(env.CLAUDE_CONFIG_DIR) ?? join(home, ".claude"), "settings.json"),
      join(home, ".gemini", "antigravity", "hooks.json"),
      join(home, ".gemini", "config", "hooks.json"),
      join(home, ".antigravity", "hooks.json"),
    ].some(registered)
  );
}
export function setupNote(
  env: DiscoveryEnv,
  cwd: string,
  assets: YamlMap | undefined,
  h = detectDiscoveryHarness(env),
): string {
  if (h !== "t3") return "";
  const profile = profileFor(assets, h);
  if (exportPath(env) !== undefined || profile?.has("discovery_command") === true) return "";
  try {
    const path = discoveryCachePath({ env, cwd, harness: h, environmentId: env.T3_ENVIRONMENT_ID });
    if (readDiscoveryCache(path) || hasDiscoveryHook(env) || !hourlyNote(env, ".setup-note.t3"))
      return "";
    return (
      'note: set AO_HARNESS_DISCOVERY_FILE to the harness export or register this PostToolUse command once for t3 discovery: "' +
      skillFile("scripts/orch") +
      '" discover --hook\n'
    );
  } catch {
    return "";
  }
}
export function usable(
  cache: DiscoveryCache,
  assets: YamlMap | undefined,
  now: Date,
  offline = false,
): boolean {
  if (
    !cache.verified ||
    cache.source === "manual" ||
    (assets !== undefined && cache.assets_providers_hash !== assetsProvidersHash(assets))
  )
    return false;
  if (offline) return true;
  const cfg = assets === undefined ? undefined : preference(assets, "discovery.stale_max_seconds");
  const value = cfg instanceof Map ? cfg.get(cache.source) : cfg;
  const max =
    typeof value === "number" && Number.isInteger(value) && value > 0
      ? value
      : cache.source === "cli"
        ? 86400
        : 604800;
  return now.getTime() - Date.parse(cache.captured_at) <= max * 1000;
}
export function staleAdvice(env: DiscoveryEnv, text: string): string {
  const match = pythonRegex(
    String.raw`^note: using stale ([a-zA-Z0-9_.-]+) discovery cache\n`,
  ).exec(text);
  if (!match || hourlyNote(env, ".stale-note." + match[1])) return text;
  return text.slice(match[0].length);
}
function hourlyNote(env: DiscoveryEnv, name: string): boolean {
  const xdg = trimOpt(env.XDG_STATE_HOME) ?? "";
  const home = trimOpt(env.HOME) ?? "";
  const state = isAbsolute(xdg) ? xdg : isAbsolute(home) ? join(home, ".local", "state") : "";
  if (state === "") return false;
  const dir = join(state, "agent-orchestration", "discovery");
  const marker = join(dir, name);
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(marker + ".lock");
    try {
      const prior = fs.lstatSync(marker, { throwIfNoEntry: false });
      if (!prior || Date.now() - prior.mtimeMs >= 3600000) {
        if (prior) fs.unlinkSync(marker);
        fs.writeFileSync(marker, "", { flag: "wx", mode: 0o600 });
        return true;
      }
    } finally {
      fs.rmdirSync(marker + ".lock");
    }
  } catch {
    /* Concurrent readers or a read-only state directory suppress the advisory. */
  }
  return false;
}

const messages = {
  assets: "could not read the configured assets",
  environment: "invalid environment scope",
  integrity: "provider capabilities failed the discovery integrity check",
  payload: "expected usable provider capabilities",
  write: "could not write the discovery cache",
} as const;

export type HookRejection = keyof typeof messages;

export function recordHookRejection(cachePath: string, reason: HookRejection): void {
  try {
    writeDiscoveryText(discoveryRejectionPath(cachePath), reason + "\n");
  } catch {
    // A read-only state directory must not affect the tool call.
  }
}

export function hookRejectionNote(env: DiscoveryEnv, cwd: string, explicit?: string): string {
  const harness = detectDiscoveryHarness(env, explicit);
  if (harness === undefined) return "";
  try {
    const cachePath = resolve(
      cwd,
      discoveryCachePath({
        env,
        cwd,
        harness,
        environmentId: env.T3_ENVIRONMENT_ID,
      }),
    );
    const sidecar = discoveryRejectionPath(cachePath);
    const rejected = fs.lstatSync(sidecar, { throwIfNoEntry: false });
    if (rejected?.isFile() !== true) return "";
    const saved = fs.lstatSync(cachePath, { throwIfNoEntry: false });
    if (saved?.isFile() === true) {
      if (saved.mtimeMs > rejected.mtimeMs) return "";
      const cache = readDiscoveryCache(cachePath);
      if (cache !== undefined && cache.pairs.length > 0 && isDiscoveryCacheFresh(cache)) return "";
    }
    const reason = readExport(sidecar, cwd)?.trim();
    // Treat the sidecar as untrusted and render only predefined messages.
    if (reason !== undefined && Object.hasOwn(messages, reason))
      return "note: discovery hook rejected capture: " + messages[reason as HookRejection] + "\n";
  } catch {
    // An invalid scope cannot have a discovery sidecar.
  }
  return "";
}
