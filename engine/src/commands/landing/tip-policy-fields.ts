import { strip } from "../../core/yaml.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { catalogModels, loadCatalog, truthy } from "../../reviewer-selection/entry.ts";
import { repoOf } from "../ledger/log-repo.ts";
import { Defer, defer } from "../review/node-round-helpers.ts";
import { catalogFile } from "../review/review-identity.ts";
import { parseField, splitItems, SURFACE } from "../selection/policy-fields.ts";
import type { Json } from "./entry.ts";
import * as f from "./forge/entry.ts";

export { repoOf, SURFACE };

function rejectSpecial(name: string, key: string): void {
  if (name === "__proto__") defer(key);
}

export function retroField(key: string, raw: string, hasLanes: boolean): Json {
  if (key === "Retro land" && !hasLanes) return raw;
  try {
    if (parseField(key, raw, ".").errors.length) return defer(key);
    if (key === "Retro land") {
      const command = raw.startsWith("`") && raw.endsWith("`") ? raw.slice(1, -1).trim() : raw;
      if (!pythonRegex(String.raw`^[A-Za-z0-9_ ./=:{}-]+\Z`).test(command) || !command.trim())
        return defer(key);
      return command;
    }
    const value = f.pyJsonLoads(raw, key === "Retro" || key === "Retro lanes");
    if (!f.isDict(value)) return defer(key);
    const result: Record<string, Json> = {};
    for (const name of value.keys()) {
      const item = value.get(name);
      rejectSpecial(name, key);
      if (item instanceof f.PyFloat && Number.isFinite(item.value)) result[name] = item.value;
      else if (
        item === null ||
        typeof item === "boolean" ||
        typeof item === "string" ||
        typeof item === "number"
      )
        result[name] = item;
      else return defer(key);
    }
    return result;
  } catch (error) {
    if (error instanceof Defer) throw error;
    return defer(key);
  }
}

export type TipCatalog = { readonly catalogPath?: string; readonly assetsPath: string };

export function tipFamilies(options: TipCatalog): ReadonlySet<string> {
  const families = new Set<string>();
  for (const model of catalogModels(
    loadCatalog(catalogFile(options.catalogPath), options.assetsPath),
  )) {
    const family = model.get("family");
    if (!truthy(family)) continue;
    if (typeof family !== "string") return defer("tip Models");
    families.add(family.toLowerCase());
  }
  return families;
}

const MODEL_ARROW = pythonRegex(String.raw`^(.*?)\s*(?:→|->)\s*(.+)$`);
const MODEL_FAMILY = pythonRegex(String.raw`^family:([A-Za-z0-9_-]+)\s*(.*)$`);

function balanced(note: string): boolean {
  let depth = 0;
  for (const c of note) {
    if (c === "(") depth++;
    if (c === ")" && --depth < 0) return false;
  }
  return depth === 0;
}

export function modelsField(raw: string, families: ReadonlySet<string>): Json {
  return splitItems(raw).map((item) => {
    const arrow = MODEL_ARROW.exec(item);
    const task = strip(arrow?.[1] ?? "");
    const target = MODEL_FAMILY.exec(strip(arrow?.[2] ?? ""));
    const family = target?.[1]?.toLowerCase();
    if (task === "" || family === undefined || (families.size > 0 && !families.has(family)))
      return defer("tip Models");
    const trailing = strip(target?.[2] ?? "");
    if (trailing === "") return { task, family, note: null };
    const note = trailing.slice(1, -1);
    if (!trailing.startsWith("(") || !trailing.endsWith(")") || !balanced(note))
      return defer("tip Models");
    return { task, family, note: strip(note) };
  });
}
