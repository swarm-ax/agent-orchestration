import { deferNow } from "../commands/shared/result.ts";
import type { YamlValue } from "../core/yaml.ts";
import { pythonRegex } from "../parity/regex.ts";

// The non-ASCII rule (#1708): inside these sets `casefold`, `\w` and code point counts agree with Python.

// Opaque text (plan prose, notes, titles, comments): ASCII plus BMP letters, punctuation and symbols.
const UNREAD = pythonRegex(String.raw`[^\x00-\x7f\p{L}\p{P}\p{S}]`);
// Astral, and the letters Python's and JavaScript's ignore-case matching pair differently.
const UNPAIRED = pythonRegex(String.raw`[\u0130\u0131\u017f\u212a\u{10000}-\u{10ffff}]`);
// Interpreted text (keys, ids, names, prefixes): Latin-1 letters only, without `×`, `÷` and `ß`.
const INTERPRETED = pythonRegex(String.raw`^[\t\x20-\x7e\xc0-\xd6\xd8-\xde\xe0-\xf6\xf8-\xff]*\Z`);
// Assets take no control characters: both YAML readers must see the same lines and spaces.
const CONTROL = pythonRegex(String.raw`[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]`);
const ASCII = pythonRegex(String.raw`^[\x00-\x7f]*\Z`);
const UTF8_LOCALE = pythonRegex(String.raw`^(?:C|POSIX|.*\.utf-?8)\Z`, "i");
// Keys whose string value is only shown, never matched.
const SHOWN = new Set(["plan", "note", "notes", "name"]);

// The separators `os.path` splits on, and the IDs `orch_harness` accepts.
export const SEPARATORS = pythonRegex(String.raw`[\\/]`);
export const PROVIDER_ID = pythonRegex(String.raw`^[A-Za-z0-9._/-]+\Z`);
export const HARNESS_ID = pythonRegex(String.raw`^[A-Za-z0-9][A-Za-z0-9._-]*\Z`);

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** The file's text when it is UTF-8 inside the opaque set (a BOM is outside it). */
export function opaqueText(bytes: Uint8Array, what: string): string {
  let text: string;
  try {
    text = utf8.decode(bytes);
  } catch {
    return deferNow(`${what} not UTF-8`);
  }
  if (UNREAD.test(text) || UNPAIRED.test(text))
    deferNow(`${what} holds text Python may read differently`);
  return text;
}

export function interpreted(text: string): string {
  if (!INTERPRETED.test(text)) deferNow("a name holds text Python may read differently");
  return text;
}

/** Anchors, aliases, tags and block scalars, which the YAML subset keeps as text. */
function plainNode(text: string): string {
  if (text !== "" && "&*!|>".includes(text.charAt(0))) deferNow("assets use YAML node syntax");
  return text;
}

/** Every key and every matched value of the assets is interpreted text. */
export function admit(value: YamlValue, shown = false): void {
  if (value instanceof Map) {
    for (const [key, item] of value) {
      interpreted(plainNode(key));
      admit(item, SHOWN.has(key));
    }
  } else if (Array.isArray(value)) for (const item of value) admit(item, shown);
  else if (typeof value === "string") {
    plainNode(value);
    if (!shown) interpreted(value);
  }
}

/** The assets file's text, before it is parsed. */
export function assetsText(bytes: Uint8Array): string {
  const text = opaqueText(bytes, "assets");
  if (CONTROL.test(text)) deferNow("assets hold control characters");
  return text;
}

/** Non-ASCII output is the oracle's bytes only where Python also writes UTF-8. */
export function printable(
  stdout: string,
  env: Readonly<Record<string, string | undefined>>,
): string {
  if (ASCII.test(stdout)) return stdout;
  const locale = [env.LC_ALL, env.LC_CTYPE, env.LANG].find((v) => v !== undefined && v !== "");
  const forced = env.PYTHONIOENCODING !== undefined || env.PYTHONUTF8 === "0";
  if (forced || !UTF8_LOCALE.test(locale ?? "C"))
    deferNow("non-ASCII output outside a UTF-8 locale");
  return stdout;
}
