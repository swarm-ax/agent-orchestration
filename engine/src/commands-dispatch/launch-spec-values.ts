// The values of a launch spec as Python holds them. The YAML tree stores `int` and `float` as one
// JS number, so each numeric slot keeps its text: a refusal then prints Python's `repr`.
import { floatRepr } from "../commands/landing/forge/py-json.ts";
import { pyRepr } from "../core/policy-text.ts";
import { asciiDigits, parseYaml, type YamlValue } from "../core/yaml.ts";
import { deferNow } from "./result.ts";

// `int()` refuses longer literals, so Python ends on a traceback there.
const MAX_DIGITS = 4300;

// Per container of the last parsed tree, the text of each numeric slot.
let slots = new Map<object, Map<string, string>>();

export function parseSpecTree(text: string): YamlValue {
  slots = new Map<object, Map<string, string>>();
  return parseYaml(text, {
    pythonNumerals: true,
    number: (raw) => {
      if (!raw.includes(".") && raw.length > MAX_DIGITS) deferNow("spec number");
    },
    // A repeated key keeps its last value, and so its last text.
    numberSlot: (parent, key, raw) => {
      const texts = slots.get(parent) ?? new Map<string, string>();
      texts.set(key, asciiDigits(raw));
      slots.set(parent, texts);
    },
  });
}

function numberRepr(value: number, text: string): string {
  if (text.includes(".")) return floatRepr(Number(text));
  return Number.isSafeInteger(value) ? String(value) : BigInt(text).toString();
}

/** Python `repr()` of a value that is not a number. */
export function repr(value: YamlValue | undefined): string {
  if (value === undefined || value === null) return "None";
  if (typeof value === "boolean") return value ? "True" : "False";
  if (typeof value === "string") return pyRepr(value);
  if (Array.isArray(value))
    return `[${value.map((_item, at) => reprAt(value, String(at))).join(", ")}]`;
  if (value instanceof Map) {
    const items = [...value.keys()].map((key) => `${pyRepr(key)}: ${reprAt(value, key)}`);
    return `{${items.join(", ")}}`;
  }
  return deferNow("a spec value needs Python repr");
}

/** `repr(parent[key])`; an absent key reads as `None`. */
export function reprAt(parent: YamlValue[] | Map<string, YamlValue>, key: string): string {
  const value = Array.isArray(parent) ? parent[Number(key)] : parent.get(key);
  if (typeof value !== "number") return repr(value);
  return numberRepr(value, slots.get(parent)?.get(key) ?? String(value));
}

/** Is `parent[key]` a Python int that is not negative? A float or a bool is not one. */
export function isCount(parent: Map<string, YamlValue>, key: string): boolean {
  const value = parent.get(key);
  return (
    typeof value === "number" && value >= 0 && slots.get(parent)?.get(key)?.includes(".") !== true
  );
}

/** Python truthiness. */
export function truthy(value: YamlValue | undefined): boolean {
  if (Array.isArray(value)) return value.length > 0;
  if (value instanceof Map) return value.size > 0;
  return value !== undefined && value !== null && value !== false && value !== 0 && value !== "";
}
