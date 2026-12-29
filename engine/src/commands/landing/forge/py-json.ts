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

const LOST = "Python's int keeps digits a JS number lost";

/** A Python int past 2**53, which a JS number would round; only an exact read makes one. `String()`
 * gives its digits, and turning it into a JS number or JSON text defers. */
export class PyInt {
  readonly value: bigint;
  constructor(value: bigint) {
    this.value = value;
  }
  toString(): string {
    return this.value.toString();
  }
  valueOf(): never {
    throw new Defer(LOST);
  }
  toJSON(): never {
    throw new Defer(LOST);
  }
}

/** A decoded value: `number` is a Python int (always a safe integer), `PyInt` one past 2**53,
 * `PyFloat` a Python float. */
export type PyJson =
  | null
  | boolean
  | number
  | string
  | PyFloat
  | PyInt
  | readonly PyJson[]
  | PyObject;
/**
 * A Python dict: a Map keeps every key as data in first appearance order, where a plain object
 * lists integer-like keys first and treats `__proto__` specially.
 */
export type PyObject = ReadonlyMap<string, PyJson>;

export const isDict = (value: PyJson | undefined): value is PyObject => value instanceof Map;

export const isList = (value: PyJson | undefined): value is readonly PyJson[] =>
  Array.isArray(value);

/** `obj.get(key)`: `undefined` stands for Python's `None` default. */
export const get = (obj: PyObject, key: string): PyJson | undefined => obj.get(key);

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
// Python from 3.10.7 refuses int text past PYTHONINTMAXSTRDIGITS digits, never set below 640.
const DIGITS = 640;
// Python 3.14 reads about 57,000 levels and 4,300 digits by default.
const LENIENT = { depth: 50_000, digits: 4300 };

export class JsonIntegerLimit extends Defer {}

const isDigit = (char: string | undefined): boolean =>
  char !== undefined && char >= "0" && char <= "9";
const unitIn = (unit: string | undefined, low: number, high: number): boolean => {
  const code = unit === undefined ? Number.NaN : unit.charCodeAt(0);
  return code >= low && code <= high;
};
const isHigh = (unit: string | undefined) => unitIn(unit, 0xd800, 0xdbff);
const isLow = (unit: string | undefined) => unitIn(unit, 0xdc00, 0xdfff);
const split = (): never => {
  throw new Defer("a surrogate pair split between a literal and an escape");
};

type Reader = {
  at: number;
  readonly text: string;
  readonly unique: boolean;
  readonly exact: boolean;
  readonly lenient: boolean;
};

function cursor(text: string, unique: boolean, exact: boolean, lenient = false): Reader {
  return { at: 0, text, unique, exact, lenient };
}

function failRead(reader: Reader, reason: string): never {
  throw new JsonDecodeError(`${reason}: char ${reader.at}`);
}

function peek(reader: Reader): string | undefined {
  return reader.text[reader.at];
}

function skipSpace(reader: Reader): void {
  for (let char = peek(reader); char !== undefined && SPACE.includes(char); char = peek(reader))
    reader.at++;
}

function readValue(reader: Reader, depth: number): PyJson {
  const char = peek(reader);
  if ((char === "{" || char === "[") && depth >= DEPTH) {
    if (reader.lenient) return readDeep(reader);
    throw new Defer("JSON nests too deep to decide Python's RecursionError");
  }
  if (char === "{") return readObject(reader, depth + 1);
  if (char === "[") return readArray(reader, depth + 1);
  if (char === '"') return readString(reader);
  for (const [word, value] of WORDS) {
    if (!reader.text.startsWith(word, reader.at)) continue;
    reader.at += word.length;
    return value;
  }
  return char === "-" || isDigit(char) ? readNumber(reader) : failRead(reader, "Expecting value");
}

function readNumber(reader: Reader): PyJson {
  const start = reader.at;
  if (peek(reader) === "-") reader.at++;
  if (peek(reader) === "0") reader.at++;
  else if (isDigit(peek(reader))) readDigits(reader);
  else failRead(reader, "Expecting value");
  let float = false;
  if (peek(reader) === "." && isDigit(reader.text[reader.at + 1])) {
    reader.at++;
    float = readDigits(reader);
  }
  if (peek(reader) === "e" || peek(reader) === "E") {
    const mark = reader.at++;
    if (peek(reader) === "+" || peek(reader) === "-") reader.at++;
    if (isDigit(peek(reader))) float = readDigits(reader);
    else reader.at = mark;
  }
  const text = reader.text.slice(start, reader.at);
  const value = Number(text);
  if (float) return new PyFloat(value);
  if (Number.isSafeInteger(value)) return value === 0 ? 0 : value;
  if (!reader.exact) throw new Defer("JSON integer beyond 2**53");
  if (text.replace("-", "").length > (reader.lenient ? LENIENT.digits : DIGITS))
    throw new JsonIntegerLimit("Python's int digit limit decides this");
  return new PyInt(BigInt(text));
}

function readDigits(reader: Reader): true {
  while (isDigit(peek(reader))) reader.at++;
  return true;
}

/**
 * A string. Python joins only an escaped surrogate pair: a literal half next to an escaped half
 * stays two code points, which a JS string cannot tell from the pair, so that defers. Only a
 * string built in memory has a lone literal half; decoded bytes never do.
 */
function readString(reader: Reader): string {
  let out = "";
  const text: string = reader.text;
  let run = ++reader.at;
  let escaped = "";
  for (;;) {
    let at = run;
    let code = text.charCodeAt(at);
    while (code >= 32 && code !== 34 && code !== 92) {
      at++;
      code = text.charCodeAt(at);
    }
    reader.at = at;
    const char = text[at];
    if (char === undefined) return failRead(reader, "Unterminated string");
    const literal = text.slice(run, at);
    if (isHigh(escaped) && isLow(literal[0])) split();
    out += literal;
    if (char === '"') {
      reader.at++;
      return out;
    }
    if (char !== "\\") return failRead(reader, "Invalid control character");
    escaped = readEscape(reader);
    if (isLow(escaped) && isHigh(literal.at(-1))) split();
    out += escaped;
    run = reader.at;
  }
}

/**
 * One escape. `\uXXXX` gives one UTF-16 unit, so an escaped surrogate pair reads as the one code
 * point Python joins it into, and a lone surrogate stays lone in both.
 */
function readEscape(reader: Reader): string {
  const kind = reader.text[reader.at + 1];
  if (kind === "u") {
    const digits = reader.text.slice(reader.at + 2, reader.at + 6);
    if (!HEX4.test(digits)) return failRead(reader, "Invalid \\uXXXX escape");
    reader.at += 6;
    return String.fromCharCode(Number.parseInt(digits, 16));
  }
  const mapped = kind === undefined ? undefined : ESCAPES.get(kind);
  if (mapped === undefined) return failRead(reader, "Invalid \\escape");
  reader.at += 2;
  return mapped;
}

function readObject(reader: Reader, depth: number): PyObject {
  const pairs: [string, PyJson][] = [];
  reader.at++;
  skipSpace(reader);
  if (peek(reader) === "}") {
    reader.at++;
    return buildObject(reader, pairs);
  }
  for (;;) {
    const key = readKey(reader);
    pairs.push([key, readValue(reader, depth)]);
    if (closes(reader, "}")) return buildObject(reader, pairs);
  }
}

/** A member's name, its colon and the spaces around it. */
function readKey(reader: Reader): string {
  if (peek(reader) !== '"') failRead(reader, "Expecting property name enclosed in double quotes");
  const key = readString(reader);
  skipSpace(reader);
  if (peek(reader) !== ":") failRead(reader, "Expecting ':' delimiter");
  reader.at++;
  skipSpace(reader);
  return key;
}

/** A container past `DEPTH`, read with a list of the open ones instead of the call stack. */
function readDeep(reader: Reader): PyJson {
  const open: { list: boolean; key: string; items: PyJson[]; pairs: [string, PyJson][] }[] = [];
  for (;;) {
    const char = peek(reader);
    let value: PyJson;
    if (char === "{" || char === "[") {
      if (open.length >= LENIENT.depth) throw new Defer("JSON nests past Python's limit");
      const list = char === "[";
      reader.at++;
      skipSpace(reader);
      if (peek(reader) !== (list ? "]" : "}")) {
        open.push({ list, key: list ? "" : readKey(reader), items: [], pairs: [] });
        continue;
      }
      reader.at++;
      value = list ? [] : buildObject(reader, []);
    } else value = readValue(reader, 0);
    for (;;) {
      const top = open.at(-1);
      if (top === undefined) return value;
      if (top.list) top.items.push(value);
      else top.pairs.push([top.key, value]);
      if (!closes(reader, top.list ? "]" : "}")) {
        if (!top.list) top.key = readKey(reader);
        break;
      }
      open.pop();
      value = top.list ? top.items : buildObject(reader, top.pairs);
    }
  }
}

function readArray(reader: Reader, depth: number): readonly PyJson[] {
  const items: PyJson[] = [];
  reader.at++;
  skipSpace(reader);
  if (peek(reader) === "]") {
    reader.at++;
    return items;
  }
  for (;;) {
    items.push(readValue(reader, depth));
    if (closes(reader, "]")) return items;
  }
}

/** After a member: true past the closing bracket, false past a comma and its spaces. */
function closes(reader: Reader, bracket: string): boolean {
  skipSpace(reader);
  const char = peek(reader);
  reader.at++;
  if (char === bracket) return true;
  if (char !== ",") failRead(reader, "Expecting ',' delimiter");
  skipSpace(reader);
  return false;
}

/** The object hook: `_no_dup_pairs` when unique, else a dict (the last value, the first place). */
function buildObject(reader: Reader, pairs: readonly (readonly [string, PyJson])[]): PyObject {
  const dict = new Map(pairs);
  if (reader.unique && dict.size !== pairs.length) throw new DupKeyError();
  return dict;
}

/** `json.JSONDecoder().raw_decode(text)`: one value at the start of `text`, and where it ends. */
export function pyJsonRawDecode(text: string): readonly [PyJson, number] {
  const reader = cursor(text, false, false);
  return [readValue(reader, 0), reader.at];
}

/**
 * `json.loads(text)`, or with `unique` `json.loads(text, object_pairs_hook=_no_dup_pairs)`. Throws
 * `JsonDecodeError` or `DupKeyError` where Python raises; deep nesting defers, and so do integers
 * past 2**53 unless `exact` reads them as `PyInt` (to 640 digits).
 */
export function pyJsonLoads(text: string, unique = false, exact = false): PyJson {
  return document(cursor(text, unique, exact));
}

/** `json.loads(text)` with Python 3.14's default limits, for data whose unread members must not
 * decide the outcome. Big ints read as `PyInt`. */
export const pyJsonLoadsLenient = (text: string): PyJson =>
  document(cursor(text, false, true, true));

function document(reader: Reader): PyJson {
  skipSpace(reader);
  const value = readValue(reader, 0);
  skipSpace(reader);
  if (reader.at !== reader.text.length) failRead(reader, "Extra data");
  return value;
}
