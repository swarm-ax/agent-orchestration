import { resolve } from "node:path";

import { isWholeDecimal } from "../../core/yaml-decimals.ts";
import { parseYaml, type YamlMap, type YamlValue } from "../../core/yaml.ts";
import { assetsText, plainNode } from "../../host/text.ts";
import { readRegularFile } from "../../regular-file.ts";
import { PyFloat, PyInt } from "../landing/forge/py-json.ts";
import { deferNow } from "../shared/result.ts";

function unsafeIntTokens(cwd: string, path: string, expected: number): string[] {
  const text = assetsText(readRegularFile(resolve(cwd, path)));
  const tokens: string[] = [];
  const state = { discarded: false };
  parseYaml(text, {
    plain: plainNode,
    number: (token) => {
      if (!token.includes(".") && !Number.isSafeInteger(Number(token))) tokens.push(token);
    },
    discarded: () => {
      state.discarded = true;
    },
  });
  if (state.discarded || tokens.length !== expected)
    return deferNow("prod-check unsafe integer prod_remote needs Python");
  return tokens;
}

function countUnsafeInts(parent: object, key: string, item: YamlValue): number {
  if (typeof item === "number") {
    if (!Number.isFinite(item))
      return deferNow("prod-check non-finite numeric prod_remote needs Python");
    return Number.isInteger(item) && !Number.isSafeInteger(item) && !isWholeDecimal(parent, key)
      ? 1
      : 0;
  }
  if (Array.isArray(item)) {
    let total = 0;
    for (let i = 0; i < item.length; i++)
      total += countUnsafeInts(item, String(i), item[i] ?? null);
    return total;
  }
  if (item instanceof Map) {
    let total = 0;
    item.forEach((v, k) => {
      total += countUnsafeInts(item, k, v);
    });
    return total;
  }
  return 0;
}

function wrapPyValue(parent: object, key: string, item: YamlValue, nextInt: () => string): unknown {
  if (typeof item === "number") {
    if (isWholeDecimal(parent, key) || !Number.isInteger(item)) return new PyFloat(item);
    if (Number.isSafeInteger(item)) return item;
    const token = nextInt();
    if (token.replace("-", "").length > 640)
      return deferNow("prod-check unsafe integer prod_remote needs Python");
    return new PyInt(BigInt(token));
  }
  if (Array.isArray(item)) return item.map((el, i) => wrapPyValue(item, String(i), el, nextInt));
  if (item instanceof Map) {
    const out = new Map<string, unknown>();
    item.forEach((v, k) => {
      out.set(k, wrapPyValue(item, k, v, nextInt));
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
  const expected = countUnsafeInts(prefs, "prod_remote", raw);
  const tokens = expected === 0 ? [] : unsafeIntTokens(cwd, path, expected);
  let cursor = 0;
  return wrapPyValue(prefs, "prod_remote", raw, () => {
    const token = tokens[cursor++];
    if (token === undefined) return deferNow("prod-check unsafe integer prod_remote needs Python");
    return token;
  });
}
