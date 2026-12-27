// The part of assets.yaml that decides what `log` writes. Everything the port does not mirror
// (split layout, ledger settings in a harness overlay) defers. Repository and provider aliases are
// resolved by the host layer, for a `reader`. The storage checks are shared with the review append,
// which takes repo aliases as they are.
import { resolve } from "node:path";

import {
  parseAssets,
  parseYaml,
  preference,
  type YamlMap,
  type YamlValue,
} from "../../core/entry.ts";
import { assetView, effectivePreferences, openAssets } from "../../host/assets.ts";
import { plainNode } from "../../host/text.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { aliasRepo, repoAliases } from "../landing/identity.ts";
import { fromCwd, readBounded, textOf } from "../ops/files.ts";
import { deferNow } from "../shared/result.ts";
import { isAbsent } from "../shared/sandbox.ts";
import { ROTATE_BYTES } from "./store.ts";

export type LogAssets = {
  path: string;
  present: boolean;
  assets: YamlMap;
  text: string;
  /** `ledger.rotate_bytes`: the size at which the ledger rotates; 0 is never. */
  rotateAt: number;
  /** `_alias_repo` of a repository name. */
  repoKey: (name: string) => string;
  /** `_pool_id`: the pool a provider name belongs to. */
  pool: (provider: string) => string;
};

const MAX_BYTES = 1024 * 1024;
/** `_positive_int`: Python ignores a cap above this. */
const MAX_CAP = 2 ** 31 - 1;
const PRINTABLE = pythonRegex(String.raw`^[\x20-\x7e]*\Z`);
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
export function checkStorage(assets: YamlMap): void {
  for (const [key, allowed] of FIXED) {
    const value = preference(assets, `ledger.${key}`);
    if (value !== undefined && !allowed.includes(value)) deferNow(`ledger.${key} needs Python`);
  }
}

/** The ledger keys `checkStorage` and `rotateAt` decide. */
export const STORAGE_KEYS: readonly string[] = ["rotate_bytes", ...FIXED.map(([key]) => key)];

function checkLedger(assets: YamlMap, reader: boolean): void {
  checkStorage(assets);
  const aliases = preference(assets, "ledger.repo_aliases");
  if (!reader && aliases !== undefined && !(aliases instanceof Map && aliases.size === 0))
    deferNow("repo aliases need Python");
}

export function rotateAt(assets: YamlMap): number {
  const value = preference(assets, "ledger.rotate_bytes") ?? ROTATE_BYTES;
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= MAX_CAP
    ? value
    : deferNow("ledger.rotate_bytes needs Python");
}

/** A harness overlay is merged over the preferences: one that touches the ledger defers. */
export function checkOverlays(assets: YamlMap): void {
  if (!assets.has("harnesses")) return;
  const scopes = assets.get("harnesses");
  if (!(scopes instanceof Map)) deferNow("harness overlays need Python");
  for (const scope of scopes.values()) {
    if (!(scope instanceof Map)) deferNow("harness overlays need Python");
    const own = scope.get("preferences");
    if (own !== undefined && !(own instanceof Map && !own.has("ledger")))
      deferNow("harness preferences need Python");
  }
}

const pools = (assets: YamlMap): [string, YamlMap][] => {
  const list = assets.get("providers");
  if (!Array.isArray(list)) return [];
  return list.flatMap((pool): [string, YamlMap][] => {
    const id = pool instanceof Map ? pool.get("id") : undefined;
    return pool instanceof Map && typeof id === "string" && id !== "" ? [[id, pool]] : [];
  });
};

/** Aliases and repeated or non-ASCII ids make Python's provider mapping more than a lookup. */
function checkProviders(assets: YamlMap, reader: boolean): void {
  const seen = new Set<string>();
  for (const [id, pool] of pools(assets)) {
    const key = id.toLowerCase();
    if ((!reader && pool.has("aliases")) || seen.has(key) || !PRINTABLE.test(id))
      deferNow("provider mapping needs Python");
    seen.add(key);
  }
}

type HostInput = Parameters<typeof openAssets>[0];
type Names = Pick<LogAssets, "repoKey" | "pool">;

const named = (value: YamlValue | undefined): boolean =>
  value !== undefined && !(value instanceof Map && value.size === 0);

const ownPool = (assets: YamlMap, provider: string): string =>
  pools(assets).find(([id]) => id.toLowerCase() === provider.toLowerCase())?.[0] ?? provider;

/** A replaced name Python's messages would show as written: ASCII, within `_shown`'s 80. */
function plainKey(name: string, key: string): string {
  if (key !== name && (key.length > 80 || !PRINTABLE.test(key)))
    deferNow("aliased repository name needs Python");
  return key;
}

/** Aliases are read through the host layer, which models both kinds. */
function namesOf(input: HostInput, assets: YamlMap, scoped = false): Names {
  const aliased = named(preference(assets, "ledger.repo_aliases"));
  if (!aliased && pools(assets).every(([, pool]) => !pool.has("aliases")))
    return { repoKey: (name) => name, pool: (id) => ownPool(assets, id) };
  if (input.assetsPath.split("/").includes("..")) deferNow("assets path needs Python");
  const view = scoped ? assetView(input, assets) : openAssets(input);
  return {
    repoKey: (name) => plainKey(name, view.repoKey(name)),
    pool: (id) => view.canonicalProvider(id),
  };
}

/** `--ledger` as Python opens it; a spelling that `resolve` would read differently defers. */
export function namedLedger(given: string, cwd: string): string | undefined {
  if (given === "") return undefined;
  const parts = given.split("/");
  if (
    given.startsWith("~") ||
    given.startsWith("//") ||
    given.endsWith("/") ||
    parts.includes("..")
  )
    deferNow("ledger path needs Python");
  const path = resolve(cwd, given);
  return path;
}

function readLogMapping(content: string, path: string, scoped: boolean): YamlMap {
  const loaded = scoped ? parseAssets(content, path, undefined, false, true) : undefined;
  const raw =
    loaded === undefined
      ? parseYaml(content, { pythonNumerals: true })
      : loaded.ok
        ? loaded.assets
        : undefined;
  if (!(raw instanceof Map)) deferNow("assets are not a mapping");
  return raw;
}

/**
 * The assets file next to the ledger: absent reads as empty, any surprise defers. Like Python, it
 * opens the name as given (a `..` follows the link before it) and puts the ledger beside `path`,
 * the normalized name. A `reader` takes repo and provider aliases, which the host layer must then
 * admit.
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
): LogAssets & { aliases: ReadonlyMap<string, string> } {
  const input = { cwd, assetsPath: given, env };
  const view = readStorage(input, true, false);
  const aliases = repoAliases(view.assets);
  const pool =
    provider !== undefined && pools(view.assets).some(([, p]) => p.has("aliases"))
      ? namesOf(input, view.assets, false).pool
      : (id: string) => ownPool(view.assets, id);
  return { ...view, aliases, pool, repoKey: (name: string) => aliasRepo(name, aliases) ?? name };
}

function readStorage(
  input: HostInput,
  reader: boolean,
  scoped: boolean,
): Omit<LogAssets, "repoKey" | "pool"> {
  const { cwd, assetsPath: given, env } = input;
  const path = resolve(cwd, given);
  if (given.startsWith("~") || given.startsWith("//")) deferNow("assets path needs Python");
  if (!["", "0", "1"].includes(env.AO_LEDGER_INDEX ?? "")) deferNow("AO_LEDGER_INDEX is invalid");
  const opened = fromCwd(cwd, given);
  if (isAbsent(opened)) {
    const none = new Map();
    return { path, present: false, assets: none, text: "", rotateAt: ROTATE_BYTES };
  }
  const content = textOf(readBounded(opened, MAX_BYTES), MAX_BYTES);
  if (content === undefined || oddStorageText(content)) deferNow("assets need Python to read");
  const raw = readLogMapping(content, opened, scoped);
  checkLedger(raw, reader);
  if (!scoped) checkOverlays(raw);
  const assets = scoped ? new Map(effectivePreferences(raw, input)) : raw;
  if (scoped) assets.delete("harnesses");
  if (!reader && scoped) checkLedger(assets, reader);
  checkProviders(assets, reader);
  if (
    scoped &&
    (named(preference(assets, "ledger.repo_aliases")) ||
      pools(assets).some(([, pool]) => pool.has("aliases")))
  ) {
    parseAssets(content, opened, plainNode, false, true);
  }
  return { path, present: true, assets, text: content, rotateAt: rotateAt(raw) };
}

/** `canonicalize_receipt`: the `provider_instance` a select carries, if any. */
export function providerInstance(
  { assets, pool }: LogAssets,
  provider: string,
): string | undefined {
  const id = pool(provider);
  const found = pools(assets).find(([each]) => each === id)?.[1];
  const cap = found?.get("max_concurrent");
  const capped = typeof cap === "number" && Number.isInteger(cap) && cap > 0 && cap <= MAX_CAP;
  return id !== provider || capped ? id : undefined;
}

/** `ledger.friction_default_*`, or Python's built-in value when the file sets none. */
export function frictionDefault(
  assets: YamlMap,
  key: "category" | "severity",
  choices: readonly string[],
): string {
  const value = preference(assets, `ledger.friction_default_${key}`);
  if (value === undefined) return key === "category" ? "unknown" : "P3";
  return typeof value === "string" && choices.includes(value)
    ? value
    : deferNow("friction default needs Python");
}
