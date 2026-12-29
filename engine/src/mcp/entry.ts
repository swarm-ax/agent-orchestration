import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import process from "node:process";

import { skillFile } from "../skill-dir.ts";
import { daemonSend } from "./daemon.ts";
import { transportSend } from "./proxy.ts";
import { createHandler, serveStdio } from "./server.ts";
import { freshHandler, guardSkew } from "./skew.ts";

const limits = {
  AO_MCP_BYTE_BUDGET: { fallback: 16_384, min: 1024, max: 1_048_576 },
  AO_MCP_CALL_TIMEOUT_MS: { fallback: 55_000, min: 1000, max: 600_000 },
  AO_MCP_LISTEN_IDLE_SECONDS: { fallback: 14_400, min: 1, max: 86_400 },
  AO_MCP_MAX_LISTENERS: { fallback: 1024, min: 1, max: 65_536 },
};

export function setting(env: NodeJS.ProcessEnv, name: keyof typeof limits): number {
  const { fallback, min, max } = limits[name];
  const raw = env[name] ?? "";
  const value = raw === "" ? fallback : Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max)
    throw new Error(`action: set ${name} to an integer from ${min} to ${max}, or unset it`);
  return value;
}

export function outputDirectory(env: NodeJS.ProcessEnv): string {
  const state = env.XDG_STATE_HOME ?? join(homedir(), ".local/state");
  return env.AO_MCP_OUTPUT_DIR ?? join(state, "agent-orchestration/mcp-output");
}

// The installed skill, not a path beside the code: the downloaded bundle runs from the cache.
function skillVersion(env: NodeJS.ProcessEnv): string {
  const skill = skillFile("SKILL.md", env);
  return readFileSync(skill, "utf8").split('version: "')[1]?.split('"')[0] ?? "unknown";
}

function installedVersion(started: string, env: NodeJS.ProcessEnv): string {
  try {
    return skillVersion(env);
  } catch {
    return started;
  }
}

export async function runMcp(env: NodeJS.ProcessEnv = process.env): Promise<number> {
  try {
    const enabled = env.AO_MCP !== "0";
    if (!enabled) console.error("action: AO_MCP=0 serves no tools; unset it or use the orch CLI");
    const timeout = setting(env, "AO_MCP_CALL_TIMEOUT_MS");
    const started = skillVersion(env);
    const served = createHandler({
      send: daemonSend(transportSend(timeout, env), undefined, env),
      version: started,
      enabled,
      byteBudget: setting(env, "AO_MCP_BYTE_BUDGET"),
      outputDir: outputDirectory(env),
    });
    const handle = guardSkew(
      served,
      () => installedVersion(started, env),
      started,
      freshHandler(timeout + 5000),
    );
    await serveStdio(handle, process.stdin, process.stdout);
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 2;
  }
}

if (import.meta.main) process.exitCode = await runMcp();
