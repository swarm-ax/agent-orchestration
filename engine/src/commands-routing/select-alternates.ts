// `select --catalog` and `--plans-dir`: the two inputs a call may read from somewhere else.
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { plainCatalogRules } from "../commands/ops/check-local.ts";
import { parseYaml, type YamlValue } from "../core/yaml.ts";
import { pythonRegex } from "../parity/regex.ts";
import { readRegularFile } from "../regular-file.ts";
export { requirePlainPath } from "./quiet-state.ts";
import { deferNow } from "./types.ts";

const wholeDecimal = pythonRegex(String.raw`\.0+\Z`);
const utf8 = new TextDecoder("utf-8", { fatal: true });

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

/** A whole number written `65.0` stays a float on Python's receipts; the readers here forget it. */
function parsed(path: string): YamlValue {
  return parseYaml(utf8.decode(readRegularFile(path)), {
    number: (raw) => {
      if (wholeDecimal.test(raw)) deferNow("a whole score written as a decimal");
    },
  });
}

/** Python ends in a traceback on a catalog it cannot load, so only a well-formed one is read here. */
function requireCatalog(path: string): void {
  let catalog: YamlValue;
  try {
    catalog = parsed(path);
  } catch {
    return deferNow("the --catalog file needs Python");
  }
  const models = catalog instanceof Map ? catalog.get("models") : undefined;
  if (
    !(catalog instanceof Map) ||
    !Array.isArray(models) ||
    !models.every(model) ||
    !plainCatalogRules(catalog)
  )
    deferNow("the --catalog file needs Python");
}

type Alternates = { catalogPath: string | undefined; plansDir: string | undefined };

/**
 * The paths as `select` reads them, unset when they name what it reads anyway. `""` reads as absent.
 */
export function alternates(
  catalog: string,
  plans: string,
  cwd: string,
  assetsPath: string,
): Alternates {
  let catalogPath: string | undefined;
  if (catalog !== "") {
    if (catalog.split("/").includes("..") || catalog.endsWith("/")) deferNow("catalog path form");
    catalogPath = resolve(cwd, catalog);
    requireCatalog(catalogPath);
  }
  return { catalogPath, plansDir: otherPlansDir(plans, cwd, assetsPath) };
}

function otherPlansDir(plans: string, cwd: string, assetsPath: string): string | undefined {
  if (plans === "") return undefined;
  // Python expands a `~`, and a `..` after a link names another folder for it.
  if (plans.startsWith("~") || plans.split("/").includes("..")) deferNow("plans path form");
  const folder = resolve(cwd, plans);
  const usual = dirname(resolve(cwd, assetsPath));
  if (folder === join(usual, "plans")) return undefined;
  // The receipt's own decimal check looks for the local catalog beside the plans folder.
  if (existsSync(join(usual, "catalog.local.yaml")))
    deferNow("a local catalog beside another plans folder");
  return folder;
}
