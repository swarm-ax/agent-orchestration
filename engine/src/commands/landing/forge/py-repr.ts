// Python's `repr` of a decoded JSON value, as `{value!r}` prints it in forge advisories. A text
// prints as itself only where Python's Unicode tables are known here (forge-text's `printable`).
import { pyRepr } from "../../../core/policy-text.ts";
import { Defer } from "../../review/report-text.ts";
import { printable } from "./forge-text.ts";
import { floatRepr, isDict, isList, PyFloat, PyInt } from "./py-json.ts";
import type { PyJson } from "./py-json.ts";

/** `repr(text)`; a character Python's tables decide (astral and lone surrogates included) defers. */
export function reprText(text: string): string {
  for (const char of text) printable(char);
  return pyRepr(text);
}

/** `repr(value)` for `None`, a bool, an int, a float, a text, a list or a dict. */
export function reprJson(value: PyJson | undefined): string {
  if (typeof value === "string") return reprText(value);
  if (isList(value)) return `[${value.map(reprJson).join(", ")}]`;
  if (isDict(value))
    return `{${[...value].map(([key, item]) => `${reprText(key)}: ${reprJson(item)}`).join(", ")}}`;
  return pyStr(value);
}

/** Python str leaves text unquoted and uses repr for container members. */
export function pyStr(value: PyJson | undefined): string {
  if (value === undefined || value === null) return "None";
  if (typeof value === "boolean") return value ? "True" : "False";
  if (typeof value === "string") return value;
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) throw new Defer("Python's int keeps digits a JS number lost");
    return String(value);
  }
  if (value instanceof PyFloat) return floatRepr(value.value);
  if (value instanceof PyInt) return String(value);
  return reprJson(value);
}
