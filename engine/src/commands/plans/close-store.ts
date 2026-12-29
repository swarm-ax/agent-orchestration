import { isAbsolute } from "node:path";

import { pyStrip } from "../../commands-plans/types.ts";
import { pyPrintable } from "../../host/text.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { accessSync, constants, statSync } from "../../regular-file.ts";
import { deferNow } from "../shared/result.ts";
import { shellWords } from "../shared/shell-words.ts";
import type { PlansEnv } from "./plan-file.ts";

const DEFAULTS = new Set(["enabled", "command", "producer", "repo", "timeout_seconds"]);
const PRODUCER = pythonRegex(String.raw`^[a-z0-9]+(?:-[a-z0-9]+)*\Z`);
const LOCAL_REPO = pythonRegex(String.raw`^local-[a-f0-9]{12}\Z`);
const REPO_PART = pythonRegex(String.raw`^[a-z0-9._-]+\Z`);

export type EvidenceSpec = { enabled: "auto" | true; exe: string } | undefined;

function validRepo(value: unknown): boolean {
  if (value === null) return true;
  if (typeof value !== "string") return false;
  const lower = value.toLowerCase();
  if (LOCAL_REPO.test(lower)) return true;
  return (
    lower.includes("/") &&
    !lower.startsWith("local-") &&
    lower.split("/").every((part) => REPO_PART.test(part) && part !== "." && part !== "..")
  );
}

function commandArgv(value: unknown): string[] | undefined {
  if (typeof value !== "string" || !pyPrintable(value)) return undefined;
  const words = shellWords(value);
  return Array.isArray(words) && words.length > 0 && pyStrip(words[0] ?? "") !== ""
    ? words
    : undefined;
}

const field = (map: Map<unknown, unknown>, key: string, fallback: unknown): unknown =>
  map.has(key) ? map.get(key) : fallback;

/**
 * Python's `orch_evidence_sink._ready` "store cannot act" predicate (no spawn, no lock):
 * returns `undefined` when invalid settings or `enabled: false` prevent the store from acting.
 */
export function evidenceSpec(configured: unknown): EvidenceSpec {
  const map: unknown = configured ?? new Map<unknown, unknown>();
  if (!(map instanceof Map)) return undefined;
  for (const key of map.keys()) if (typeof key !== "string" || !DEFAULTS.has(key)) return undefined;
  const enabled = field(map, "enabled", "auto");
  if (enabled !== "auto" && typeof enabled !== "boolean") return undefined;
  const argv = commandArgv(field(map, "command", "swarmready evidence"));
  const producer = field(map, "producer", "agent-orchestration");
  const repo = field(map, "repo", null);
  const timeout = field(map, "timeout_seconds", 2);
  const valid =
    argv !== undefined &&
    typeof producer === "string" &&
    PRODUCER.test(producer) &&
    validRepo(repo) &&
    typeof timeout === "number" &&
    timeout > 0 &&
    timeout <= 60;
  if (!valid || enabled === false) return undefined;
  return { enabled, exe: argv[0] as string };
}

function isExecutable(path: string): boolean {
  try {
    if (statSync(path).isDirectory()) return false;
    accessSync(path, constants.F_OK | constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

const joinRaw = (dir: string, file: string): string =>
  dir.endsWith("/") ? dir + file : `${dir}/${file}`;

/** Read-only `shutil.which` check: preserves path components (`bin/..`, trailing `/`) as the OS sees them. */
export function checkEvidence(
  env: Pick<PlansEnv, "cwd" | "env">,
  spec: EvidenceSpec,
): string | undefined {
  if (spec === undefined) return undefined;
  if (spec.exe.includes("/")) {
    const target = isAbsolute(spec.exe) ? spec.exe : joinRaw(env.cwd, spec.exe);
    if (isExecutable(target)) deferNow("an evidence store may be on PATH");
  } else {
    const rawPath = env.env.PATH;
    if (rawPath === undefined) deferNow("an evidence store may be on PATH");
    if (rawPath !== "")
      for (const dir of rawPath.split(":")) {
        const base = dir === "" ? env.cwd : isAbsolute(dir) ? dir : joinRaw(env.cwd, dir);
        if (isExecutable(joinRaw(base, spec.exe))) deferNow("an evidence store may be on PATH");
      }
  }
  return spec.enabled === true ? "evidence: store command not found\n" : undefined;
}
