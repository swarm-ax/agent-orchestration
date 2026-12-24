import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { sqliteCode } from "../projection/sqlite.ts";
import { InstallError, isReason, isSha256, isTarget, isVersion, type Reason } from "./fields.ts";
import { codeOf, messageOf, replaceFile } from "./files.ts";

const HEALTH_FILE = "native.health.json";
const MAX_BYTES = 4096;

export type Outcome =
  | { status: "installed" | "cached"; engine: "native"; reason: null }
  | { status: "fallback"; engine: "node" | "none"; reason: Reason };
export type Release = { version: string; target: string; sha256: string };
/** The skill launcher records its own failures with `engine: "python"`, the fallback it runs. */
type Recorded = Outcome | { status: "fallback"; engine: "python"; reason: Reason };
type Health = { schema: 1 } & Recorded & Release & { updated_at: string };

export type Fallback = {
  status: "fallback";
  engine: "node" | "none";
  reason: Reason;
  detail: string;
  action: string;
};

const ACTIONS: Partial<Record<Reason, string>> = {
  blocked: "allow the binary in the host security policy and rerun the install",
  lock_busy: "rerun after the other install ends",
  pin_mismatch: "use the engine.txt and the manifest of the same engine release",
  offline: "restore network access and rerun the install",
  sandbox: "rerun outside the sandbox or set AO_BIN_CACHE_DIR to a writable directory",
  unsupported: "use a supported Linux or macOS host",
};

export function fallback(error: unknown, platform: string): Fallback {
  const denied = ["EACCES", "EPERM", "EROFS"].includes(codeOf(error));
  let reason: Reason = denied || [8, 14].includes(sqliteCode(error) ?? 0) ? "sandbox" : "error";
  if (error instanceof InstallError) reason = error.reason;
  const engine = ["linux", "darwin"].includes(platform) ? "node" : "none";
  const action = ACTIONS[reason] ?? "correct the reported problem and rerun the install";
  return { status: "fallback", engine, reason, detail: messageOf(error), action };
}

/** Records the last install. The fields are listed one by one so that no error text gets in. */
export function writeHealth(cache: string, outcome: Outcome, release: Release, now: number): void {
  const { status, engine, reason } = outcome;
  const { version, target, sha256 } = release;
  const updated_at = new Date(now).toISOString();
  const health = { schema: 1, status, engine, reason, version, target, sha256, updated_at };
  replaceFile(cache, HEALTH_FILE, JSON.stringify(health) + "\n");
}

function isHealth(value: unknown): value is Health {
  if (typeof value !== "object" || value === null) return false;
  const { schema, status, engine, reason, version, target, sha256, updated_at } = value as Record<
    string,
    unknown
  >;
  const outcome =
    status === "fallback"
      ? (engine === "node" || engine === "none" || engine === "python") && isReason(reason)
      : (status === "installed" || status === "cached") && engine === "native" && reason === null;
  const release = isVersion(version) && isTarget(target) && isSha256(sha256);
  const dated = typeof updated_at === "string" && !Number.isNaN(Date.parse(updated_at));
  return schema === 1 && outcome && release && dated;
}

/** The last recorded install, or `undefined` when there is no valid record. */
export function readHealth(cache: string): Health | undefined {
  const path = join(cache, HEALTH_FILE);
  try {
    const found = lstatSync(path);
    if (!found.isFile() || found.size > MAX_BYTES) return undefined;
    const value: unknown = JSON.parse(readFileSync(path, "utf8"));
    return isHealth(value) ? value : undefined;
  } catch {
    return undefined;
  }
}
