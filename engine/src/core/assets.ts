// Assets lookup and tolerant loading, matching def_assets and _read_assets (without
// validation) in skills/agent-orchestration/scripts/orch_assets.py. I/O is injected.
import { copyNumberSpelling, isWholeDecimal, markDecimal } from "./yaml-decimals.ts";
import { parseYaml, strip } from "./yaml.ts";
import type { YamlMap, YamlOptions, YamlValue } from "./yaml.ts";

/** Override: a non-empty `AGENT_ORCHESTRATION_ASSETS` names the file (empty means unset). */
export const ASSETS_ENV = "AGENT_ORCHESTRATION_ASSETS";
/** Default: this path under the home directory. */
export const DEFAULT_ASSETS = ".config/agent-orchestration/assets.yaml";

/** Returns the file bytes, `undefined` when the file does not exist, and throws when unreadable. */
export type ReadBytes = (path: string) => Uint8Array | undefined;
export type AssetsLoad =
  | { ok: true; assets: YamlMap }
  | { ok: false; reason: "unreadable" | "not-a-mapping"; message: string };

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export function assetsPath(
  env: Readonly<Record<string, string | undefined>>,
  home: string,
): string {
  const override = env[ASSETS_ENV];
  if (override !== undefined && override !== "") return override;
  let end = home.length;
  while (end > 0 && home[end - 1] === "/") end--;
  return `${home.slice(0, end)}/${DEFAULT_ASSETS}`;
}

export { isWholeDecimal } from "./yaml-decimals.ts";

/** A missing file or an empty document yields an empty mapping; other top-level values fail. */
export function parseAssets(
  text: string,
  path: string,
  plain?: (text: string) => void,
  trackDecimals = false,
  pythonNumerals = false,
  hooks?: Pick<YamlOptions, "numberSlot" | "discarded">,
): AssetsLoad {
  const options = {
    pythonNumerals,
    ...(plain === undefined ? {} : { plain }),
    ...(trackDecimals ? { wholeDecimal: markDecimal } : {}),
    ...hooks,
  };
  const assets = parseYaml(text, options);
  if (assets === null) return { ok: true, assets: new Map() };
  if (assets instanceof Map) return { ok: true, assets };
  return { ok: false, reason: "not-a-mapping", message: `${path}: expected a top-level mapping` };
}

export function loadAssets(path: string, read: ReadBytes, trackDecimals = false): AssetsLoad {
  let text: string;
  try {
    const bytes = read(path);
    if (bytes === undefined) return { ok: true, assets: new Map() };
    text = utf8.decode(bytes);
  } catch {
    return {
      ok: false,
      reason: "unreadable",
      message: "restore read access to assets.yaml and rerun",
    };
  }
  return parseAssets(text, path, undefined, trackDecimals);
}

/**
 * `preferences.<dotted key>`; `undefined` when a segment is absent or not a mapping.
 * An explicit empty value is `null`, as in Python `_preference`.
 */
export function preference(assets: YamlMap, key: string): YamlValue | undefined {
  let value: YamlValue | undefined = assets.get("preferences");
  for (const part of key.split(".")) {
    if (!(value instanceof Map) || !value.has(part)) return undefined;
    value = value.get(part);
  }
  return value;
}

export function preferenceNumber(assets: YamlMap, key: string, fallback: number): number {
  const value = preference(assets, key);
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

export function preferenceString(assets: YamlMap, key: string, fallback: string): string {
  const value = preference(assets, key);
  return typeof value === "string" ? value : fallback;
}

export function preferenceBoolean(assets: YamlMap, key: string, fallback: boolean): boolean {
  const value = preference(assets, key);
  return typeof value === "boolean" ? value : fallback;
}

/** Python's `_process_option` for an integer: any other value, empty ones included, is `fallback`. */
export function preferenceInt(
  assets: YamlMap,
  key: string,
  least: number,
  fallback: number,
): number {
  const at = key.lastIndexOf(".");
  const section = preference(assets, key.slice(0, at));
  if (!(section instanceof Map)) return fallback;
  const value = section.get(key.slice(at + 1));
  if (typeof value !== "number" || !Number.isInteger(value)) return fallback;
  // Python bounds these integers for timedelta conversions.
  if (value < least || value > 2 ** 31 - 1) return fallback;
  return isWholeDecimal(section, key.slice(at + 1)) ? fallback : value;
}

/** Non-blank string entries of a list, like `model_avoid_entries`; `fallback` when not a list. */
export function preferenceStrings(
  assets: YamlMap,
  key: string,
  fallback: readonly string[],
): readonly string[] {
  const value = preference(assets, key);
  if (!Array.isArray(value)) return fallback;
  return value.filter((entry): entry is string => typeof entry === "string" && strip(entry) !== "");
}

/** Merge preference maps recursively and preserve the spelling of numeric leaves. */
export function mergePreferences(base: YamlValue | undefined, overlay: YamlMap): YamlMap {
  const result = base instanceof Map ? new Map(base) : new Map<string, YamlValue>();
  if (base instanceof Map) for (const key of base.keys()) copyNumberSpelling(result, key, base);
  for (const [key, value] of Array.from(overlay)) {
    result.set(key, value instanceof Map ? mergePreferences(result.get(key), value) : value);
    copyNumberSpelling(result, key, overlay);
  }
  return result;
}
