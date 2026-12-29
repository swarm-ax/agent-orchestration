// `select --catalog` and `--plans-dir`: the two inputs a call may read from somewhere else.
import { statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { plainCatalogRules } from "../commands/ops/check-local.ts";
import { parseYaml, type YamlValue } from "../core/yaml.ts";
import { pythonRegex } from "../parity/regex.ts";
import * as models from "../reviewer-selection/entry.ts";
import { text, type Flags } from "./argv.ts";
import { COSTS } from "./rank.ts";
import { selectJournal, type SelectInputs } from "./select-journal.ts";
export { requirePlainPath } from "./quiet-state.ts";
import { deferNow, type LockedInputs } from "./types.ts";

const plainInteger = pythonRegex(String.raw`^-?(0|[1-9][0-9]*)\Z`);

type Check = (value: YamlValue) => boolean;

const word: Check = (value) => typeof value === "string" && value !== "";
const words: Check = (value) => Array.isArray(value) && value.every(word);
const scores: Check = (value) =>
  value instanceof Map && [...value.values()].every((score) => typeof score === "number");

// Every field the ranking reads as a type Python would fail on otherwise.
const FIELDS: ReadonlyMap<string, Check> = new Map([
  ["id", word],
  ["name", word],
  ["family", word],
  ["rating", word],
  ["source", word],
  ["cost", (value) => typeof value === "string" && COSTS.includes(value)],
  ["scores", scores],
  ["aliases", words],
  ["strengths", words],
]);

const model: Check = (value) =>
  value instanceof Map &&
  value.has("id") &&
  value.has("cost") &&
  [...value].every(([key, item]) => FIELDS.get(key)?.(item) !== false);

/** A whole value spelled otherwise is a float on Python's receipts, or loses digits here. */
function requirePlainWhole(raw: string): void {
  const value = Number(raw);
  if (Number.isFinite(value) && !Number.isInteger(value)) return;
  if (!plainInteger.test(raw) || !Number.isSafeInteger(value))
    deferNow("a whole score not written as a plain integer");
}

export type QueryFiles = {
  catalog: models.Catalog | undefined;
  plansDir: string | undefined;
  inputs: SelectInputs;
  /** The `--catalog` of a call that records: read with the other inputs the lock covers. */
  recorded?: string;
  ranged?: boolean;
  locked?: LockedInputs;
};

/** The overlay beside the assets, which every catalog read merges. */
export const localCatalog = (assets: string): string => join(dirname(assets), "catalog.local.yaml");

export function requirePlainLocal(assets: string, inputs: SelectInputs): void {
  const local = inputs.read(localCatalog(assets), 1 << 20);
  if (local !== undefined) parseYaml(local, { number: requirePlainWhole });
}

const DIRECT = ["--override", "--reason", "--surface-rule", "--prefer-family"];
const RANGE = ["--base", "--head", "--final-review"];

export const hasReviewRange = (flags: Flags): boolean => RANGE.some((key) => flags.has(key));

/** Python holds the reviews lock over the whole ranking only when it has both a ref and a run ID. */
function recordingFiles(flags: Flags, cwd: string): QueryFiles {
  const offers = text(flags, "--available");
  const ranged = hasReviewRange(flags);
  if (
    text(flags, "--ref").trim() === "" ||
    text(flags, "--run-id") === "" ||
    text(flags, "--role") === "orchestrator" ||
    (ranged && (text(flags, "--role") === "implementer" || !text(flags, "--implementer"))) ||
    offers === "" ||
    offers.startsWith("@") ||
    ["--plan", "--plans-dir", ...DIRECT].some((key) => flags.has(key))
  )
    deferNow("recording with alternate select inputs");
  const recorded = pathOf(cwd, text(flags, "--catalog"));
  return {
    catalog: undefined,
    plansDir: undefined,
    inputs: selectJournal(),
    recorded,
    ranged,
  };
}

function pathOf(cwd: string, given: string): string {
  const path = resolve(cwd, given);
  if (given.startsWith("~") || path !== (given.startsWith("/") ? given : joinLiteral(cwd, given)))
    deferNow("select path form");
  return path;
}
function joinLiteral(cwd: string, given: string): string {
  return cwd.endsWith("/") ? cwd + given : cwd + "/" + given;
}

export function readCatalog(path: string, assets: string, inputs: SelectInputs): models.Catalog {
  const source = inputs.read(path, 1 << 20) ?? deferNow("missing catalog");
  const normalized = source.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
  const catalog = parseYaml(normalized, { number: requirePlainWhole });
  const entries = catalog instanceof Map ? catalog.get("models") : undefined;
  if (
    !(catalog instanceof Map) ||
    !Array.isArray(entries) ||
    !entries.every(model) ||
    !plainCatalogRules(catalog)
  )
    deferNow("unsupported catalog");
  return models.loadCatalog(
    path,
    assets,
    (file) => inputs.read(file, 1 << 20),
    () => normalized,
  );
}

export function queryFiles(flags: Flags, cwd: string, assetsPath: string): QueryFiles | undefined {
  if (!flags.has("--catalog") && !flags.has("--plans-dir")) return undefined;
  if (["--ref", "--run-id", "--plan"].some((key) => flags.has(key)))
    return recordingFiles(flags, cwd);
  if (!flags.has("--available") || [...DIRECT, ...RANGE].some((key) => flags.has(key)))
    deferNow("alternate select inputs need a direct query");
  if (
    assetsPath.startsWith("~") ||
    assetsPath.endsWith("/") ||
    assetsPath.split("/").includes("..")
  )
    deferNow("assets path form");
  try {
    const assets = resolve(cwd, assetsPath);
    const inputs = selectJournal();
    requirePlainLocal(assets, inputs);
    const plansDir = flags.has("--plans-dir") ? pathOf(cwd, text(flags, "--plans-dir")) : undefined;
    if (plansDir !== undefined && !statSync(plansDir).isDirectory())
      deferNow("invalid plans directory");
    const catalog = flags.has("--catalog")
      ? readCatalog(pathOf(cwd, text(flags, "--catalog")), assets, inputs)
      : undefined;
    return { catalog, plansDir, inputs };
  } catch {
    return deferNow("unsafe select input");
  }
}
