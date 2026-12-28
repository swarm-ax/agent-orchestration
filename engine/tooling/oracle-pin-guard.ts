import { globSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SPAWN_RE = /\b(?:spawn|spawnSync|execFile|execFileSync|subprocess\.run)\b/u;
const DYN_ORCH_RE =
  /(?:\borch(?:\.pathname|\.lead)?|scripts\/orch\.py["']?)\s*,\s*(?:\.\.\.)?[a-zA-Z_$]/u;
const GLOBS = [
  "src/**/*.process.test.ts",
  "src/**/*.perf.test.ts",
  "tooling/**/*.process.test.ts",
  "tooling/**/*.perf.test.ts",
];

export function releasedCommands(repoRoot: string): string[] {
  const path = join(repoRoot, "skills/agent-orchestration/scripts/orch-launcher.sh");
  const match = /^RELEASED='([^']*)'$/mu.exec(readFileSync(path, "utf8"));
  if (match === null) throw new Error("orch-launcher.sh: missing or malformed RELEASED='...' line");
  return (match[1] ?? "").trim().split(/\s+/u).filter(Boolean);
}

export function needsOraclePin(source: string, released: readonly string[]): boolean {
  if (released.length === 0 || !source.includes("scripts/orch.py") || !SPAWN_RE.test(source))
    return false;
  const alt = released.map((word) => word.replaceAll(/[.*+?^${}()|[\]\\]/gu, "\\$&")).join("|");
  const spawnCmd = new RegExp(
    `\\b(?:spawn|spawnSync|execFile|execFileSync|subprocess\\.run)\\(\\s*(?!["']git["'])[^;]{0,240}["'](?:${alt})["']`,
    "u",
  );
  const cmdArg = new RegExp(
    `(?:\\(\\s*["'](?:${alt})["']\\s*[,)]|\\[\\s*["'](?:${alt})["']\\s*[,\\]]|\\b(?:command|cmd)\\s*:\\s*["'](?:${alt})["'])`,
    "u",
  );
  return spawnCmd.test(source) || (DYN_ORCH_RE.test(source) && cmdArg.test(source));
}

export function checkOraclePins(
  engineRoot: string,
  repoRoot = resolve(engineRoot, ".."),
): string[] {
  const released = releasedCommands(repoRoot);
  if (released.length === 0) return [];
  const errors: string[] = [];
  for (const file of globSync(GLOBS, { cwd: engineRoot }).sort()) {
    const source = readFileSync(join(engineRoot, file), "utf8");
    if (!source.includes("_AO_HANDED_OFF") && needsOraclePin(source, released)) {
      errors.push(
        `engine/${file}: spawns orch.py with a RELEASED command (${released.join(", ")}) without _AO_HANDED_OFF=1.`,
      );
    }
  }
  return errors;
}

if (import.meta.main) {
  const errors = checkOraclePins(fileURLToPath(new URL("..", import.meta.url)));
  for (const error of errors) console.error(error);
  if (errors.length) process.exitCode = 1;
}
