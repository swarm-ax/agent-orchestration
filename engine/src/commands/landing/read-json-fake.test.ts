// A `ReadJson` reader over the text a test cell carries, keeping the contract in `ports.ts`: it reads the
// text as Python's `json.load` does (`pyJsonLoads`) and defers where `JSON.parse`'s value would differ.
// Helpers only, no tests.
import { Defer } from "../review/report-text.ts";
import { DupKeyError, PyOSError, PyUnicodeError, PyValueError } from "./forge/errors.ts";
import { isDict, isList, PyFloat, PyInt, pyJsonLoads } from "./forge/py-json.ts";
import type { PyJson } from "./forge/py-json.ts";
import type { Json } from "./ports.ts";

/** `open(path, encoding="utf-8")`: strict, and a BOM stays in the text. */
const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** The value `JSON.parse` gives; a float it would read as an int (`1.0`) or cannot hold defers. */
function plain(value: PyJson): Json {
  if (value instanceof PyFloat) {
    if (Number.isInteger(value.value) || !Number.isFinite(value.value))
      throw new Defer(`${String(value)} is a float in Python`);
    return value.value;
  }
  if (value instanceof PyInt) throw new Defer("JSON.parse rounds an int past 2**53");
  if (isList(value)) return value.map(plain);
  if (isDict(value)) return Object.fromEntries([...value].map(([key, item]) => [key, plain(item)]));
  return value;
}

/** `json.loads(text)`; a parse error throws, and a value `JSON.parse` would give differently defers. */
export function jsonText(text: string): Json {
  try {
    return plain(pyJsonLoads(text, true));
  } catch (error) {
    if (error instanceof DupKeyError) throw new Defer("a JSON object repeats a key");
    throw error;
  }
}

/** `json.load` of a file's bytes; bytes that are not UTF-8 fail as Python's `ValueError`, never a `TypeError`. */
export function jsonBytes(bytes: Uint8Array): Json {
  let text: string;
  try {
    text = UTF8.decode(bytes);
  } catch {
    throw new PyUnicodeError("the file is not valid UTF-8");
  }
  return jsonText(text);
}

/** A cell file: `{"$json": text}` or `{"$bytes": hex}` is read as text, anything else is the value. */
export function cellFile(value: Json): Json {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return value;
  const { $json: text, $bytes: hex } = value as Readonly<Record<string, Json>>;
  if (typeof text === "string") return jsonText(text);
  if (typeof hex === "string") return jsonBytes(Uint8Array.from(Buffer.from(hex, "hex")));
  return value;
}

/** A Python exception as a reader that keeps the contract throws it: `OSError` and `ValueError` as
 * `PyOSError` and `PyValueError`, any other name as an `Error` of that name. */
export function pyError(name: string, message: string): Error {
  const error =
    name === "OSError"
      ? new PyOSError(message)
      : name === "ValueError"
        ? new PyValueError(message)
        : new Error(message);
  error.name = name;
  return error;
}
