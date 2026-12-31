import { statSync } from "node:fs";
import { resolve } from "node:path";

import { readBounded, textOf } from "../commands/ops/files.ts";
import { pyRepr } from "../core/entry.ts";
import { loadCatalog, type Catalog } from "../reviewer-selection/entry.ts";
import { skillFile } from "../skill-dir.ts";
import { deferNow, type LedgerEnv } from "./types.ts";

function unavailableCatalog(path: string): string | undefined {
  try {
    if (statSync(path).isDirectory()) return "IsADirectoryError";
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return "FileNotFoundError";
    if (code === "ENOTDIR") return "NotADirectoryError";
    if (code === "EACCES") return "PermissionError";
    return deferNow("handback catalog access needs Python");
  }
  const limit = 1024 * 1024;
  const file = readBounded(path, limit);
  if (!Buffer.isBuffer(file) || file.length > limit) deferNow("handback catalog needs Python");
  return textOf(file, limit) === undefined ? "UnicodeDecodeError" : undefined;
}

export function handbackCatalog(
  env: LedgerEnv,
  name: string,
  lines?: string[],
): Catalog | undefined {
  if (name.startsWith("~") || name.split("/").includes("..")) deferNow("catalog path needs Python");
  const shown = name || skillFile("catalog.yaml");
  const path = name === "" ? shown : resolve(env.cwd, name);
  const error = lines === undefined ? undefined : unavailableCatalog(path);
  if (error !== undefined) {
    lines?.push(`advisory: rung threshold unavailable (${pyRepr(shown)}: ${error})`);
    return undefined;
  }
  return loadCatalog(path, resolve(env.cwd, env.assetsPath));
}
