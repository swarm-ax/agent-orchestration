// `select --catalog` and `--plans-dir`: the two inputs a call may read from somewhere else.
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { plainCatalogRules } from "../commands/ops/check-local.ts";
import { textOf } from "../commands/ops/files.ts";
import { parseYaml, type YamlValue } from "../core/yaml.ts";
import { pythonRegex } from "../parity/regex.ts";
import { readRegularFile } from "../regular-file.ts";
export { requirePlainPath } from "./quiet-state.ts";
import { deferNow, type CatalogFile } from "./types.ts";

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
  ["cost", word],
  ["scores", scores],
  ["aliases", words],
  ["strengths", words],
]);

const model: Check = (value) =>
  value instanceof Map &&
  value.has("id") &&
  [...value].every(([key, item]) => FIELDS.get(key)?.(item) !== false);

/** A whole value spelled otherwise is a float on Python's receipts, or loses digits here. */
function requirePlainWhole(raw: string): void {
  const value = Number(raw);
  if (Number.isFinite(value) && !Number.isInteger(value)) return;
  if (!plainInteger.test(raw) || !Number.isSafeInteger(value))
    deferNow("a whole score not written as a plain integer");
}

/** One read, as text mode gives it: Python never reads a catalog again. */
function readOnce(path: string): { text: string; value: YamlValue } {
  const decoded =
    textOf(readRegularFile(path), 1 << 20) ?? deferNow("the catalog file needs Python");
  const text = decoded.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
  return { text, value: parseYaml(text, { number: requirePlainWhole }) };
}

/** Python ends in a traceback on a catalog it cannot load, so only a well-formed one is read here. */
function requireCatalog(path: string, local: string): CatalogFile {
  let read: { text: string; value: YamlValue };
  try {
    read = readOnce(path);
    // The local catalog overrides its scores.
    if (existsSync(local)) readOnce(local);
  } catch {
    return deferNow("the --catalog file needs Python");
  }
  const catalog = read.value;
  const models = catalog instanceof Map ? catalog.get("models") : undefined;
  if (
    !(catalog instanceof Map) ||
    !Array.isArray(models) ||
    !models.every(model) ||
    !plainCatalogRules(catalog)
  )
    deferNow("the --catalog file needs Python");
  return { path, text: read.text };
}

/** Python opens the literal path; `resolve` drops `.`, `..` and doubled or trailing slashes. */
function literalPath(cwd: string, given: string): string {
  const path = resolve(cwd, given);
  if (path !== (given.startsWith("/") ? given : `${cwd}/${given}`)) deferNow("path form");
  return path;
}

type Alternates = { catalog: CatalogFile | undefined; plansDir: string | undefined };

/**
 * What `select` reads instead, unset when the flags name what it reads anyway. `""` reads as absent.
 */
export function alternates(
  catalog: string,
  plans: string,
  cwd: string,
  assetsPath: string,
): Alternates {
  const usual = dirname(resolve(cwd, assetsPath));
  return {
    catalog:
      catalog === ""
        ? undefined
        : requireCatalog(literalPath(cwd, catalog), join(usual, "catalog.local.yaml")),
    plansDir: otherPlansDir(plans, cwd, usual),
  };
}

function otherPlansDir(plans: string, cwd: string, usual: string): string | undefined {
  if (plans === "") return undefined;
  // Python expands a `~`.
  if (plans.startsWith("~")) deferNow("plans path form");
  const folder = literalPath(cwd, plans);
  if (folder === join(usual, "plans")) return undefined;
  // The receipt's own decimal check looks for the local catalog beside the plans folder.
  if (existsSync(join(usual, "catalog.local.yaml")))
    deferNow("a local catalog beside another plans folder");
  return folder;
}
