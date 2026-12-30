import { isPrintableText } from "../commands/landing/forge/forge-text.ts";
import {
  isDict,
  isList,
  PyFloat,
  pyJsonLoads,
  type PyJson,
} from "../commands/landing/forge/py-json.ts";
import { pyStr, pyTruthy } from "../commands/landing/forge/py-value.ts";
import { EFFORTS, parsePme, type Pme } from "../commands/review/ledger-fields.ts";
import type { YamlValue } from "../core/yaml.ts";
import { openCatalog } from "../host/catalog.ts";
import { casefold } from "../plan-catalog/states.ts";
import {
  catalogModels,
  modelNames,
  norm,
  resolver,
  truthy,
  type Resolve,
} from "../reviewer-selection/entry.ts";
import { stringRepr, strip } from "./history-shared.ts";
import { deferNow, type LedgerEnv } from "./types.ts";

function ledgerRepr(value: PyJson): string {
  if (typeof value === "string") return stringRepr(value);
  if (isList(value)) return `[${value.map(ledgerRepr).join(", ")}]`;
  if (isDict(value)) {
    const fields: string[] = [];
    value.forEach((item, key) => {
      fields.push(`${stringRepr(key)}: ${ledgerRepr(item)}`);
    });
    return `{${fields.join(", ")}}`;
  }
  return pyStr(value);
}

function ledgerPart(value: PyJson | undefined): string {
  if (!pyTruthy(value)) return "?";
  return typeof value === "string" ? value : ledgerRepr(value ?? null);
}

const textDimension = (value: unknown): value is string | undefined =>
  typeof value === "string" || value === undefined;

const textPart = (value: string | undefined): string =>
  value === undefined || value === "" ? "?" : value;

export function rowRung(row: Record<string, unknown>, line: string): string {
  const { provider, model, effort } = row;
  if (textDimension(provider) && textDimension(model) && textDimension(effort))
    return `${textPart(provider)}:${textPart(model)}@${textPart(effort)}`;
  const exact = pyJsonLoads(line, false, true);
  return isDict(exact)
    ? `${ledgerPart(exact.get("provider"))}:${ledgerPart(exact.get("model"))}@${ledgerPart(exact.get("effort"))}`
    : "?:?@?";
}

function fallbackGroup(raw: string, names: ReadonlyMap<string, string>): [string, string, string] {
  const trimmed = strip(raw);
  const at = trimmed.lastIndexOf("@");
  const pair = at >= 0 ? trimmed.slice(0, at) : raw;
  const rawEff = at >= 0 ? trimmed.slice(at + 1) : "";
  const colon = pair.indexOf(":");
  const rawProv = colon >= 0 ? pair.slice(0, colon) : pair;
  const rawMid = colon >= 0 ? pair.slice(colon + 1) : "";
  const prov = strip(rawProv) || "?";
  const mid = strip(rawMid) || "?";
  const eff = strip(rawEff).toLowerCase() || "?";
  const canonMid = mid === "?" ? "?" : norm(names.get(norm(mid)) ?? mid);
  const key = `${prov === "?" ? "?" : norm(prov)}:${canonMid}@${eff}`;
  return [key, `${prov}:${canonMid}@${eff}`, canonMid];
}

function isAscii(text: string): boolean {
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) >= 128) return false;
  return true;
}

function groupingPme(raw: string): Pme | undefined {
  if (isAscii(raw)) return parsePme(raw);
  if (!isPrintableText(raw) || raw.includes(";")) return undefined;
  const value = strip(raw);
  const at = value.lastIndexOf("@");
  if (at < 0) return undefined;
  const pair = strip(value.slice(0, at));
  const cut = pair.includes(":") ? pair.indexOf(":") : pair.indexOf("/");
  if (cut < 0) return undefined;
  const provider = strip(pair.slice(0, cut));
  const model = strip(pair.slice(cut + 1));
  const effort = strip(value.slice(at + 1)).toLowerCase();
  return provider && model && !provider.includes(" ") && EFFORTS.includes(effort)
    ? [provider, model, effort]
    : undefined;
}

/** Port of Python's `_canon_pme(raw, catalog, key=True/False)` returning `[key, display, keyMid]`. */
function canonPme(raw: string, lookup: Resolve): [string, string, string] | undefined {
  if (!raw.isWellFormed()) deferNow("grouping text has a lone surrogate");
  const rung = groupingPme(raw);
  if (rung === undefined) return undefined;
  const [provider, rawModel, effort] = rung;
  const [exact] = lookup(rawModel, false, true);
  let keyMid: string;
  let dispMid: string;
  if (exact !== undefined) {
    const id = exact.get("id");
    if (typeof id !== "string") return undefined;
    const aliases = exact.get("aliases");
    const lowered = rawModel.toLowerCase();
    const declaredAlias =
      Array.isArray(aliases) &&
      aliases.some((alias) => typeof alias === "string" && lowered === alias.toLowerCase());
    keyMid = norm(id);
    if ((rawModel.includes("/") || rawModel.includes(":")) && declaredAlias) {
      dispMid = casefold(rawModel) !== casefold(id) ? rawModel : id;
    } else {
      dispMid = id;
    }
  } else if (lookup(rawModel, true, true)[0] !== undefined) {
    keyMid = rawModel;
    dispMid = rawModel;
  } else {
    keyMid = norm(rawModel);
    dispMid = rawModel.includes("/") || rawModel.includes(":") ? rawModel : norm(rawModel);
  }
  return [`${norm(provider)}:${keyMid}@${effort}`, `${provider}:${dispMid}@${effort}`, keyMid];
}

export type CatalogGroups = { lookup: Resolve; names: ReadonlyMap<string, string> };

export function openGroups(
  cwd: string,
  assetsPath: string,
  env: NonNullable<LedgerEnv["env"]>,
): CatalogGroups {
  const data = openCatalog({ cwd, assetsPath, env });
  const lookup = resolver(data);
  const names = new Map<string, string>();
  for (const model of catalogModels(data)) {
    const id = model.get("id");
    if (typeof id !== "string" || id === "") continue;
    for (const name of modelNames(model)) names.set(norm(name), id);
  }
  return { lookup, names };
}

export function groupRung(raw: string, { lookup, names }: CatalogGroups): [string, string, string] {
  return canonPme(raw, lookup) ?? fallbackGroup(raw, names);
}

function costText(value: YamlValue, nested = false): string {
  if (typeof value === "string") return nested ? stringRepr(value) : value;
  if (value === null) return "None";
  if (typeof value === "boolean") return value ? "True" : "False";
  if (Array.isArray(value)) return `[${value.map((item) => costText(item, true)).join(", ")}]`;
  if (value instanceof Map) {
    const fields: string[] = [];
    value.forEach((item, key) => {
      fields.push(`${stringRepr(key)}: ${costText(item, true)}`);
    });
    return `{${fields.join(", ")}}`;
  }
  if (!Number.isFinite(value) || Number.isInteger(value))
    deferNow("grouping cost needs Python numeric types");
  return pyStr(new PyFloat(value));
}

export function groupCost(model: string, { lookup }: CatalogGroups): string {
  const raw = lookup(model, true, true)[0]?.get("cost");
  return raw !== undefined && truthy(raw) ? costText(raw) : "?";
}
