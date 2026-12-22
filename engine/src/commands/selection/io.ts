import { lstatSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

import {
  loadAssets,
  loadPolicy,
  runGit,
  spawnTextExec,
  type FieldCheck,
  type Policy,
  type PolicyFile,
  type YamlMap,
} from "../../core/entry.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { deferNow } from "./types.ts";

const absent = new Set(["ENOENT", "ENOTDIR"]);
// The shared YAML reader folds `2.0` into the integer 2; Python keeps it a float (invalid).
const floatCount = pythonRegex(
  String.raw`orchestrator_min_(phases|children|hours)\W+-?[0-9]+[.eE][-+]?[0-9]`,
);

/** Parsed assets.yaml; a missing file is empty, and anything Python would reject defers. */
export function readAssets(path: string): YamlMap {
  const load = loadAssets(path, (file) => {
    try {
      const bytes = readFileSync(file);
      if (floatCount.test(bytes.toString("utf8"))) deferNow("decimal surface threshold");
      return bytes;
    } catch (error) {
      if (absent.has((error as NodeJS.ErrnoException).code ?? "")) return undefined;
      throw error;
    }
  });
  return load.ok ? load.assets : deferNow(load.message);
}

/** Git checkout root of `cwd`, or `cwd` itself outside a checkout (`_default_repo_dir`). */
export function checkoutRoot(cwd: string, env: NodeJS.ProcessEnv = process.env): string {
  const result = runGit(spawnTextExec, ["rev-parse", "--show-toplevel"], {
    cwd: resolve(cwd),
    env,
  });
  const root = result.code === 0 ? result.stdout.trim() : "";
  return statSync(root, { throwIfNoEntry: false })?.isDirectory() === true ? root : resolve(cwd);
}

const COUNTS = ["orchestrator_min_phases", "orchestrator_min_children", "orchestrator_min_hours"];
const FLAGS = [
  "delegate_high_risk",
  "orchestrator_on_stacked",
  "orchestrator_on_other_repo",
  "orchestrator_on_owner_steers",
];
const nonNumeric = pythonRegex(String.raw`NaN|Infinity|[0-9][.eE]`);

/** `Surface` JSON: the option map, or `null` when Python calls it invalid. Unknown options defer. */
export function parseSurface(raw: string): Map<string, number | boolean> | null {
  if (nonNumeric.test(raw)) deferNow("Surface needs Python json number semantics");
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const options = new Map<string, number | boolean>();
  for (const [key, item] of Object.entries(value)) {
    if (!COUNTS.includes(key) && !FLAGS.includes(key)) deferNow("unknown Surface option");
    const count = typeof item === "number" && Number.isSafeInteger(item) && item > 0;
    if (COUNTS.includes(key) ? !count || item > 2 ** 31 - 1 : typeof item !== "boolean")
      return null;
    options.set(key, item as number | boolean);
  }
  return options;
}

/**
 * `.agents/orchestration.md` or the AGENTS.md section, read the way Python reads it. A read
 * Python reports as an error (dangling link, ENOTDIR, non-file, no permission, bad UTF-8) defers.
 */
export function readPolicy(dir: string, check: FieldCheck, strict: boolean): Policy {
  const read = (file: PolicyFile): Uint8Array | undefined => {
    const path = join(dir, file);
    try {
      const info = statSync(path);
      if (info.isFile() && (info.mode & 0o444) !== 0) {
        const bytes = readFileSync(path);
        return strict ? (new TextDecoder("utf-8", { fatal: true }).decode(bytes), bytes) : bytes;
      }
    } catch (error) {
      const missing = (error as NodeJS.ErrnoException).code === "ENOENT";
      if (missing && lstatSync(path, { throwIfNoEntry: false }) === undefined) return undefined;
    }
    return deferNow("policy file Python reports as unreadable");
  };
  return loadPolicy(dir, read, check);
}
