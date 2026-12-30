import { resolve } from "node:path";

import { isWholeDecimal } from "../../core/yaml-decimals.ts";
import { parseYaml, type YamlMap, type YamlValue } from "../../core/yaml.ts";
import { assetsText, plainNode } from "../../host/text.ts";
import { readRegularFile } from "../../regular-file.ts";
import { PyFloat, PyInt } from "../landing/forge/py-json.ts";
import { deferNow } from "../shared/result.ts";

type NumberSlots = WeakMap<object, Map<string, string>>;

function readNumericSlots(cwd: string, path: string): { prefs: YamlMap; slots: NumberSlots } {
  const text = assetsText(readRegularFile(resolve(cwd, path)));
  const slots: NumberSlots = new WeakMap();
  const state = { discarded: false };
  const root = parseYaml(text, {
    plain: plainNode,
    numberSlot: (parent, key, raw) => {
      let row = slots.get(parent);
      if (row === undefined) {
        row = new Map();
        slots.set(parent, row);
      }
      row.set(key, raw);
    },
    discarded: () => {
      state.discarded = true;
    },
  });
  const prefs = root instanceof Map ? root.get("preferences") : undefined;
  if (state.discarded || !(prefs instanceof Map) || !prefs.has("prod_remote"))
    return deferNow("prod-check unsafe integer prod_remote needs Python");
  return { prefs, slots };
}

function hasUnsafeInt(parent: object, key: string, item: YamlValue): boolean {
  if (typeof item === "number") {
    if (!Number.isFinite(item))
      return deferNow("prod-check non-finite numeric prod_remote needs Python");
    return Number.isInteger(item) && !Number.isSafeInteger(item) && !isWholeDecimal(parent, key);
  }
  if (Array.isArray(item)) return item.some((el, i) => hasUnsafeInt(item, String(i), el ?? null));
  if (item instanceof Map) {
    let found = false;
    item.forEach((v, k) => {
      if (hasUnsafeInt(item, k, v)) found = true;
    });
    return found;
  }
  return false;
}

function wrapPyValue(parent: object, key: string, item: YamlValue, slots?: NumberSlots): unknown {
  if (typeof item === "number") {
    if (!Number.isFinite(item))
      return deferNow("prod-check non-finite numeric prod_remote needs Python");
    const raw = slots?.get(parent)?.get(key);
    if (slots !== undefined && raw === undefined)
      return deferNow("prod-check unsafe integer prod_remote needs Python");
    const decimal = raw !== undefined ? raw.includes(".") : isWholeDecimal(parent, key);
    if (decimal || !Number.isInteger(item)) return new PyFloat(item);
    if (Number.isSafeInteger(item)) return item;
    if (raw === undefined || raw.replace("-", "").length > 640)
      return deferNow("prod-check unsafe integer prod_remote needs Python");
    return new PyInt(BigInt(raw));
  }
  if (Array.isArray(item)) return item.map((el, i) => wrapPyValue(item, String(i), el, slots));
  if (item instanceof Map) {
    const out = new Map<string, unknown>();
    item.forEach((v, k) => {
      out.set(k, wrapPyValue(item, k, v, slots));
    });
    return out;
  }
  return item;
}

/** `preferences.prod_remote` with exact Python numeric types (`PyFloat` for floats, `PyInt` for unsafe ints). */
export function prodRemoteValue(assets: YamlMap, cwd: string, path: string): unknown {
  const prefs = assets.get("preferences");
  if (!(prefs instanceof Map) || !prefs.has("prod_remote")) return undefined;
  const raw = prefs.get("prod_remote") ?? null;
  if (!hasUnsafeInt(prefs, "prod_remote", raw)) return wrapPyValue(prefs, "prod_remote", raw);
  const parsed = readNumericSlots(cwd, path);
  return wrapPyValue(
    parsed.prefs,
    "prod_remote",
    parsed.prefs.get("prod_remote") ?? null,
    parsed.slots,
  );
}
