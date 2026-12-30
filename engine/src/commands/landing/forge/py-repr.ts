// Python's repr of decoded JSON values in forge advisories.
import { pyRepr } from "../../../core/policy-text.ts";
import { Defer } from "../../review/report-text.ts";
import { floatRepr, isDict, isList, PyFloat, PyInt } from "./py-json.ts";
import type { PyJson } from "./py-json.ts";

export const reprText = pyRepr;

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
