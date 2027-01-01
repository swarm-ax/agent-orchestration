// Ledger settings come from the raw assets file. A scoped reader resolves the calling harness's
// preferences and names separately from the settings that govern the shared ledger.
import { resolve } from "node:path";

import {
  parseAssets,
  isWholeDecimal,
  preference,
  type YamlMap,
  type YamlValue,
} from "../../core/entry.ts";
import { effectivePreferences } from "../../host/assets.ts";
import type { HostInput } from "../../host/types.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { fromCwd, readBounded, textOf } from "../ops/files.ts";
import { deferNow } from "../shared/result.ts";
import { isAbsent } from "../shared/sandbox.ts";
import {
  checkOverlays,
  checkProviders,
  failureNames,
  namesOf,
  validateScopedNames,
  type Names,
} from "./log-assets-view.ts";
import { ROTATE_BYTES } from "./store.ts";

export { checkOverlays, hasConfiguredCaps, providerInstance } from "./log-assets-view.ts";

export type LogAssets = {
  path: string;
  present: boolean;
  assets: YamlMap;
  text: string;
  /** `ledger.rotate_bytes`: the size at which the ledger rotates; 0 is never. */
  rotateAt: number;
} & Names;

const MAX_BYTES = 1024 * 1024;
/** The parser reads `2.0` as 2; Python keeps the float and rejects it where it wants an int. */
const FLOAT = pythonRegex(String.raw`(?:max_concurrent|index_[a-z_]+)["']?\s*:\s*\d+\.`);
/** A rotation size that is not plain digits (a float, an anchor, text) before any comment. */
const ODD_ROTATE = pythonRegex(
  String.raw`^[^#\n]*rotate_bytes(?!["']?[ \t]*:[ \t]*[0-9]+[ \t]*(?=[#,}\r\n]|$))`,
  "m",
);
/** Ledger settings that must be absent or hold the value the port behaves as. */
const FIXED: readonly (readonly [string, readonly YamlValue[]])[] = [
  ["layout", ["single"]],
  ["index", [true, false]],
  ["index_timeout_ms", [5000]],
  ["index_retry_min_us", [50]],
  ["index_retry_max_us", [500]],
  ["index_rebuild_attempts", [2]],
];

/** Text the parser reads differently from Python where the storage settings are concerned. */
export const oddStorageText = (content: string): boolean =>
  FLOAT.test(content) || ODD_ROTATE.test(content);

/** The ledger settings that must be absent or hold the value the port behaves as. */
export function checkStorage(assets: YamlMap, scanOnly = false, ordered = false): void {
  const ledger = preference(assets, "ledger");
  if (!(ledger instanceof Map)) return;
  for (const [key, allowed] of FIXED) {
    if (scanOnly && key !== "layout") continue;
    const value = ledger.get(key);
    if (key === "layout" && typeof value === "string" && (ordered || value !== "split")) continue;
    if (value !== undefined && (!allowed.includes(value) || isWholeDecimal(ledger, key)))
      deferNow(`ledger.${key} needs Python`);
  }
}

/** The ledger keys `checkStorage` and `rotateAt` decide. */
export const STORAGE_KEYS: readonly string[] = ["rotate_bytes", ...FIXED.map(([key]) => key)];

function checkRepoAliases(assets: YamlMap): void {
  const aliases = preference(assets, "ledger.repo_aliases");
  if (aliases !== undefined && !(aliases instanceof Map && aliases.size === 0))
    deferNow("repo aliases need Python");
}

export function rotateAt(assets: YamlMap): number {
  const ledger = preference(assets, "ledger");
  if (!(ledger instanceof Map)) return ROTATE_BYTES;
  const value = ledger.get("rotate_bytes");
  if (value === Infinity) deferNow("ledger.rotate_bytes needs Python");
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 0 ||
    isWholeDecimal(ledger, "rotate_bytes")
  )
    return ROTATE_BYTES;
  return Number.isSafeInteger(value) ? value : deferNow("ledger.rotate_bytes needs Python");
}

/** `--ledger` as Python opens it; a spelling that `resolve` would read differently defers. */
export function namedLedger(given: string, cwd: string): string | undefined {
  if (given === "") return undefined;
  if (given.startsWith("//") || given.endsWith("/") || given.split("/").includes(".."))
    deferNow("ledger path needs Python");
  return resolve(cwd, given);
}

function readLogMapping(content: string, path: string): YamlMap {
  const loaded = parseAssets(content, path, undefined, true, true);
  if (!loaded.ok) deferNow("assets are not a mapping");
  return loaded.assets;
}

/**
 * The assets file next to the ledger: absent reads as empty, any surprise defers. Like Python, it
 * opens the name as given (a `..` follows the link before it) and puts the ledger beside `path`,
 * the normalized name. A `reader` takes repository and provider aliases.
 */
export function logAssets(
  cwd: string,
  given: string,
  env: Readonly<Record<string, string | undefined>>,
  reader = false,
  scoped = false,
): LogAssets {
  const input = { cwd, assetsPath: given, env };
  const view = readStorage(input, reader, scoped);
  return { ...view, ...namesOf(input, view.assets, scoped) };
}

export function failureAssets(
  cwd: string,
  given: string,
  env: Readonly<Record<string, string | undefined>>,
  provider: string | undefined,
): LogAssets {
  const input = { cwd, assetsPath: given, env };
  const view = readStorage(input, true, false);
  return { ...view, ...failureNames(input, view.assets, provider) };
}

/** Python reads the ledger's storage settings from the unscoped file, whatever an overlay says. */
function keepStorage(view: YamlMap, raw: YamlMap): void {
  const merged = preference(view, "ledger");
  if (!(merged instanceof Map)) return;
  const own = preference(raw, "ledger");
  for (const key of STORAGE_KEYS) {
    const value = own instanceof Map ? own.get(key) : undefined;
    if (value === undefined) merged.delete(key);
    else merged.set(key, value);
  }
}

function readStorage(
  input: HostInput,
  reader: boolean,
  scoped: boolean,
): Omit<LogAssets, keyof Names> {
  const { cwd, assetsPath: given, env } = input;
  const path = resolve(cwd, given);
  if (given.startsWith("//")) deferNow("assets path needs Python");
  if (!["", "0", "1"].includes(env.AO_LEDGER_INDEX ?? "")) deferNow("AO_LEDGER_INDEX is invalid");
  const opened = fromCwd(cwd, given);
  if (isAbsent(opened)) {
    const none = new Map();
    return { path, present: false, assets: none, text: "", rotateAt: ROTATE_BYTES };
  }
  const content = textOf(readBounded(opened, MAX_BYTES), MAX_BYTES);
  if (content === undefined) deferNow("assets need Python to read");
  const raw = readLogMapping(content, opened);
  checkStorage(raw, env.AO_LEDGER_INDEX === "0");
  if (!scoped) checkOverlays(raw, input, STORAGE_KEYS);
  const assets = scoped ? new Map(effectivePreferences(raw, input)) : raw;
  if (scoped) {
    assets.delete("harnesses");
    keepStorage(assets, raw);
  }
  if (!reader) checkRepoAliases(assets);
  checkProviders(assets, reader, env);
  if (scoped) validateScopedNames(content, opened, assets);
  return { path, present: true, assets, text: content, rotateAt: rotateAt(raw) };
}

/** `ledger.friction_default_*`, or Python's built-in value when the file sets none. */
export function frictionDefault(
  assets: YamlMap,
  key: "category" | "severity",
  choices: readonly string[],
): string {
  const value = preference(assets, `ledger.friction_default_${key}`);
  if (typeof value === "string" && choices.includes(value)) return value;
  return key === "category" ? "unknown" : "P3";
}
