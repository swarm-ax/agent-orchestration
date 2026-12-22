// Python's `json.loads` for forge output: `NaN` and `Infinity`, ints kept apart from floats, and
// `object_pairs_hook=_no_dup_pairs`, which raises when an object with a repeated key closes.
import { pythonRegex } from "../../../parity/regex.ts";
import { Defer } from "../../review/report-text.ts";
import { DupKeyError, JsonDecodeError } from "./errors.ts";

/** A Python float, kept apart from ints (`1.0` is not `1`); `String()` gives Python's `repr`. */
export class PyFloat {
  readonly value: number;
  constructor(value: number) {
    this.value = value;
  }
  toString(): string {
    return floatRepr(this.value);
  }
}

/** A decoded value: `number` is a Python int (always a safe integer), `PyFloat` a Python float. */
export type PyJson = null | boolean | number | string | PyFloat | readonly PyJson[] | PyObject;
export type PyObject = { readonly [key: string]: PyJson };

export const isDict = (value: PyJson | undefined): value is PyObject =>
  typeof value === "object" &&
  value !== null &&
  !Array.isArray(value) &&
  !(value instanceof PyFloat);

export const isList = (value: PyJson | undefined): value is readonly PyJson[] =>
  Array.isArray(value);

/** `obj.get(key)`: `undefined` stands for Python's `None` default. */
export const get = (obj: PyObject, key: string): PyJson | undefined =>
  Object.hasOwn(obj, key) ? obj[key] : undefined;

/** `repr(float)`: the shortest round-trip digits, in exponent form below 1e-4 and from 1e16. */
export function floatRepr(value: number): string {
  if (Number.isNaN(value)) return "nan";
  if (!Number.isFinite(value)) return value > 0 ? "inf" : "-inf";
  if (value === 0) return Object.is(value, -0) ? "-0.0" : "0.0";
  const [mantissa = "", power = "0"] = Math.abs(value).toExponential().split("e");
  const digits = mantissa.replace(".", "");
  const exponent = Number(power);
  const sign = value < 0 ? "-" : "";
  if (exponent < -4 || exponent >= 16) {
    const head = digits.length > 1 ? `${digits.slice(0, 1)}.${digits.slice(1)}` : digits;
    const shown = String(Math.abs(exponent)).padStart(2, "0");
    return `${sign}${head}e${exponent < 0 ? "-" : "+"}${shown}`;
  }
  if (exponent < 0) return `${sign}0.${"0".repeat(-exponent - 1)}${digits}`;
  const whole = digits.slice(0, exponent + 1).padEnd(exponent + 1, "0");
  return `${sign}${whole}.${digits.slice(exponent + 1) || "0"}`;
}

const SPACE = " \t\n\r";
const HEX4 = pythonRegex(String.raw`^[0-9a-fA-F]{4}\Z`);
const ESCAPES = new Map([
  ['"', '"'],
  ["\\", "\\"],
  ["/", "/"],
  ["b", "\b"],
  ["f", "\f"],
  ["n", "\n"],
  ["r", "\r"],
  ["t", "\t"],
]);
const WORDS: readonly (readonly [string, PyJson])[] = [
  ["null", null],
  ["true", true],
  ["false", false],
  ["NaN", new PyFloat(Number.NaN)],
  ["Infinity", new PyFloat(Number.POSITIVE_INFINITY)],
  ["-Infinity", new PyFloat(Number.NEGATIVE_INFINITY)],
];
// Python's C scanner raises RecursionError, which no caller catches, far past this depth.
const DEPTH = 200;
const isDigit = (char: string | undefined): boolean =>
  char !== undefined && char >= "0" && char <= "9";

class Reader {
  at = 0;
  readonly text: string;
  readonly unique: boolean;
  constructor(text: string, unique: boolean) {
    this.text = text;
    this.unique = unique;
  }

  fail(reason: string): never {
    throw new JsonDecodeError(`${reason}: char ${this.at}`);
  }

  peek(): string | undefined {
    return this.text[this.at];
  }

  skip(): void {
    for (let char = this.peek(); char !== undefined && SPACE.includes(char); char = this.peek())
      this.at++;
  }

  value(depth: number): PyJson {
    const char = this.peek();
    if ((char === "{" || char === "[") && depth >= DEPTH)
      throw new Defer("JSON nests too deep to decide Python's RecursionError");
    if (char === "{") return this.object(depth + 1);
    if (char === "[") return this.array(depth + 1);
    if (char === '"') return this.string();
    for (const [word, value] of WORDS) {
      if (!this.text.startsWith(word, this.at)) continue;
      this.at += word.length;
      return value;
    }
    return char === "-" || isDigit(char) ? this.number() : this.fail("Expecting value");
  }

  number(): PyJson {
    const start = this.at;
    if (this.peek() === "-") this.at++;
    if (this.peek() === "0") this.at++;
    else if (isDigit(this.peek())) this.digits();
    else this.fail("Expecting value");
    let float = false;
    if (this.peek() === "." && isDigit(this.text[this.at + 1])) {
      this.at++;
      float = this.digits();
    }
    if (this.peek() === "e" || this.peek() === "E") {
      const mark = this.at++;
      if (this.peek() === "+" || this.peek() === "-") this.at++;
      if (isDigit(this.peek())) float = this.digits();
      else this.at = mark;
    }
    const value = Number(this.text.slice(start, this.at));
    if (float) return new PyFloat(value);
    if (!Number.isSafeInteger(value)) throw new Defer("JSON integer beyond 2**53");
    return value === 0 ? 0 : value;
  }

  digits(): true {
    while (isDigit(this.peek())) this.at++;
    return true;
  }

  string(): string {
    let out = "";
    let run = ++this.at;
    for (;;) {
      const char = this.peek();
      if (char === undefined) return this.fail("Unterminated string");
      if (char !== '"' && char !== "\\" && char >= " ") {
        this.at++;
        continue;
      }
      out += this.text.slice(run, this.at);
      if (char === '"') {
        this.at++;
        return out;
      }
      if (char !== "\\") return this.fail("Invalid control character");
      out += this.escape();
      run = this.at;
    }
  }

  /**
   * One escape. `\uXXXX` gives one UTF-16 unit, so an escaped surrogate pair reads as the one code
   * point Python joins it into, and a lone surrogate stays lone in both.
   */
  escape(): string {
    const kind = this.text[this.at + 1];
    if (kind === "u") {
      const digits = this.text.slice(this.at + 2, this.at + 6);
      if (!HEX4.test(digits)) return this.fail("Invalid \\uXXXX escape");
      this.at += 6;
      return String.fromCharCode(Number.parseInt(digits, 16));
    }
    const mapped = kind === undefined ? undefined : ESCAPES.get(kind);
    if (mapped === undefined) return this.fail("Invalid \\escape");
    this.at += 2;
    return mapped;
  }

  object(depth: number): PyObject {
    const pairs: [string, PyJson][] = [];
    this.at++;
    this.skip();
    if (this.peek() === "}") {
      this.at++;
      return this.build(pairs);
    }
    for (;;) {
      if (this.peek() !== '"') this.fail("Expecting property name enclosed in double quotes");
      const key = this.string();
      this.skip();
      if (this.peek() !== ":") this.fail("Expecting ':' delimiter");
      this.at++;
      this.skip();
      pairs.push([key, this.value(depth)]);
      if (this.closes("}")) return this.build(pairs);
    }
  }

  array(depth: number): readonly PyJson[] {
    const items: PyJson[] = [];
    this.at++;
    this.skip();
    if (this.peek() === "]") {
      this.at++;
      return items;
    }
    for (;;) {
      items.push(this.value(depth));
      if (this.closes("]")) return items;
    }
  }

  /** After a member: true past the closing bracket, false past a comma and its spaces. */
  closes(bracket: string): boolean {
    this.skip();
    const char = this.peek();
    this.at++;
    if (char === bracket) return true;
    if (char !== ",") this.fail("Expecting ',' delimiter");
    this.skip();
    return false;
  }

  /** The object hook: `_no_dup_pairs` when unique, else a dict (the last value, the first place). */
  build(pairs: readonly (readonly [string, PyJson])[]): PyObject {
    if (this.unique && new Set(pairs.map(([key]) => key)).size !== pairs.length)
      throw new DupKeyError();
    // fromEntries defines own properties, so a `__proto__` key stays data.
    return Object.fromEntries(pairs);
  }
}

/**
 * `json.loads(text)`, or with `unique` `json.loads(text, object_pairs_hook=_no_dup_pairs)`. Throws
 * `JsonDecodeError` or `DupKeyError` where Python raises; integers past 2**53 and deep nesting defer.
 * JS orders integer-like keys first, so callers that serialize an object must not rely on its order.
 */
export function pyJsonLoads(text: string, unique = false): PyJson {
  const reader = new Reader(text, unique);
  reader.skip();
  const value = reader.value(0);
  reader.skip();
  if (reader.at !== text.length) reader.fail("Extra data");
  return value;
}
