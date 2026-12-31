import { deferNow } from "../commands/shared/result.ts";
import type { YamlValue } from "../core/yaml.ts";
import { pythonRegex } from "../parity/regex.ts";

// Opaque text (plan prose, notes, titles, comments): ASCII plus BMP letters, punctuation and symbols
// inside ranges no Unicode version after 13 (Python 3.10) added to, so Node and Python agree on them.
// The gaps are the letters their ignore-case matching pairs differently (İ, ı, ſ, Kelvin).
const UNREAD = pythonRegex(
  String.raw`[^\x00-\x7f\p{L}\p{P}\p{S}]|[^\x00-\x7f\xa1-\u012f\u0132-\u017e\u0180-\u024f\u0370-\u052f\u2010-\u2027\u2030-\u205e\u20a0-\u20bf\u2100-\u2129\u212b-\u2426\u2500-\u2b95\u3001-\u30ff\u4e00-\u9ffc\uac00-\ud7a3\uff01-\uffee]`,
);
// Interpreted text (keys, ids, names, prefixes): Latin-1 letters only, without `×`, `÷` and `ß`.
const INTERPRETED = pythonRegex(String.raw`^[\t\x20-\x7e\xc0-\xd6\xd8-\xde\xe0-\xf6\xf8-\xff]*\Z`);
// Assets take no control characters: both YAML readers must see the same lines and spaces.
const CONTROL = pythonRegex(String.raw`[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]`);
const SPACE_END = pythonRegex(String.raw`[\t-\r\x1c-\x20]+\Z`);
export const ASCII = pythonRegex(String.raw`^[\x00-\x7f]*\Z`);
const UTF8_LOCALE = pythonRegex(String.raw`^(?:C|POSIX|.*\.utf-?8)\Z`, "i");
// `PYTHONIOENCODING` is `encoding[:errors]`; an empty encoding keeps the default.
const UTF8_IO = pythonRegex(String.raw`^(?:utf-?8)?(?::.*)?\Z`, "i");
// With `utf_8` too, another name Python has for the codec, but only the error handlers every Python
// has, spelled exactly: in development mode, Python stops at any other.
const UTF8_CODEC = pythonRegex(
  String.raw`^(?:[Uu][Tt][Ff][-_]?8)?(?::(?:strict|ignore|(?:|backslash|xmlcharref|name)replace|surrogate(?:escape|pass))?)?\Z`,
);
// Printable ASCII, then Latin-1 marks, general punctuation, arrows, technical and box symbols without
// the numeric ones: neither a letter, a digit nor whitespace to Python or Node.
const SYMBOLS = String.raw`\x20-\x7e\xa1\xa7\xab\xb0\xb1\xb6\xb7\xbb\xbf\xd7\xf7\u2010-\u2027\u2030-\u205e\u2190-\u23ff\u2500-\u2775\u2794-\u27bf`;
// Those, LF and the Latin-1 letters with one-to-one case (not `ß`, `ª`, `º` or `µ`).
const MODELLED = pythonRegex(String.raw`^[\n${SYMBOLS}\xc0-\xde\xe0-\xff]*\Z`);
// Keys whose string value is only shown, never matched.
const SHOWN = new Set(["plan", "note", "notes", "name"]);

// The separators `os.path` splits on, and the IDs `orch_harness` accepts.
export const SEPARATORS = pythonRegex(String.raw`[\\/]`);
export const PROVIDER_ID = pythonRegex(String.raw`^[A-Za-z0-9._/-]+\Z`);
export const HARNESS_ID = pythonRegex(String.raw`^[A-Za-z0-9][A-Za-z0-9._-]*\Z`);

const SINGLE_LINE_ESCAPES = pythonRegex(String.raw`[\x7f-\x9f\u2028\u2029]`, "g");

/** Quote a provider ID for a single-line diagnostic. */
export function quoteProviderId(id: string): string {
  return PROVIDER_ID.test(id)
    ? `'${id}'`
    : JSON.stringify(id).replace(
        SINGLE_LINE_ESCAPES,
        (unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`,
      );
}

export const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** Python `str.rstrip()` for text inside the opaque set, which holds no other space. */
export function rstrip(text: string): string {
  const tail = SPACE_END.exec(text);
  return tail === null ? text : text.slice(0, tail.index);
}

export const isOpaqueText = (text: string): boolean => !UNREAD.test(text);

/** Defers text that some supported Python may read, strip, match or print another way. */
export function modelledText(...texts: string[]): void {
  if (!texts.every((text) => MODELLED.test(text))) deferNow("text needs Python");
}

const CONTROLS = pythonRegex(String.raw`[\x00-\x1f\x7f]`);

/** Python `str.isprintable` for text inside the opaque set; anything outside it defers. */
export function pyPrintable(text: string): boolean {
  if (UNREAD.test(text)) deferNow("a value holds text Python may read differently");
  return !CONTROLS.test(text);
}

// Deseret letters have been assigned since Unicode 3.1. Long s is printable and a
// word character too. Substitute only for admission; plan parsers see the original text.
const PLAN_LETTERS = pythonRegex("[\u017f\u{10400}-\u{1044f}]", "g");

export function pyPlanPrintable(text: string): boolean {
  return pyPrintable(text.replace(PLAN_LETTERS, "A"));
}

/** An argument inside the opaque set; non-ASCII only where Python decodes argv as UTF-8 too. */
export function opaqueArgument(token: string, env: Env): void {
  if (token.includes("\0") || UNREAD.test(token))
    deferNow("argument holds text Python may read differently");
  printable(token, env);
}

/** The file's text when it is UTF-8 inside the opaque set (a BOM is outside it). */
export function opaqueText(bytes: Uint8Array, what: string): string {
  let text: string;
  try {
    text = utf8.decode(bytes);
  } catch {
    return deferNow(`${what} not UTF-8`);
  }
  if (!isOpaqueText(text)) deferNow(`${what} holds text Python may read differently`);
  return text;
}

export function interpreted(text: string): string {
  if (!INTERPRETED.test(text)) deferNow("a name holds text Python may read differently");
  return text;
}

/** An unquoted anchor, alias, tag or block scalar: neither reader's text means what it says. */
export function plainNode(text: string): void {
  if (text !== "" && "&*!|>".includes(text.charAt(0))) deferNow("assets use YAML node syntax");
}

/** Every key and every matched value of the assets is interpreted text. */
export function admit(value: YamlValue, shown = false): void {
  if (value instanceof Map) {
    for (const [key, item] of Array.from(value)) {
      interpreted(key);
      admit(item, SHOWN.has(key));
    }
  } else if (Array.isArray(value)) for (const item of value) admit(item, shown);
  else if (typeof value === "string" && !shown) interpreted(value);
}

export function assetsText(bytes: Uint8Array): string {
  const text = opaqueText(bytes, "assets");
  if (CONTROL.test(text)) deferNow("assets hold control characters");
  return text;
}

type Env = Readonly<Record<string, string | undefined>>;

/** Whether Python writes its output in UTF-8 under `env`: another encoding shows in ASCII output too. */
export const utf8Output = ({ PYTHONIOENCODING: io = "", PYTHONUTF8: mode = "" }: Env): boolean =>
  UTF8_IO.test(io) && ["", "0", "1"].includes(mode);

/** Defers when the environment asks Python for another output encoding. */
export function utf8Io(env: Env): void {
  if (!utf8Output(env)) deferNow("Python output is not UTF-8");
}

/** The locale the C library takes from `env`; an empty variable counts as unset. */
const localeOf = (env: Env): string =>
  [env.LC_ALL, env.LC_CTYPE, env.LANG].find((v) => v !== undefined && v !== "") ?? "C";

// A variable that Python may take, but for those read below and those that change neither its start
// nor its output. `PYTHON` itself is not one of Python's.
const LOUD_PYTHON = pythonRegex(
  String.raw`^PYTHON(?!(?:UTF8|IOENCODING|COERCECLOCALE|DONTWRITEBYTECODE|UNBUFFERED|HASHSEED|NOUSERSITE|PYCACHEPREFIX|PATH|SAFEPATH)?\Z)`,
);
// Python stops at a number over 2^32 - 1 and at most other text.
const HASH_SEED = pythonRegex(String.raw`^(?:random|[0-9]{0,9})\Z`);

/**
 * Whether a Python (3.10 on) started with `env` surely reads files, paths, arguments and Git in
 * UTF-8, writes UTF-8 and prints no notice of its own. Pure, and to be asked before any read.
 * - `PYTHONUTF8=1` is UTF-8 in every locale; unset, a UTF-8 locale is, and so is C or POSIX, or a
 *   UTF-8 locale the host lacks, because Python then turns the UTF-8 mode on by itself.
 * - `PYTHONUTF8=0`, and a locale with another or no encoding in its name, depend on the locales
 *   the host has installed, so they are false. Any other value of `PYTHONUTF8` stops Python.
 * - `PYTHONIOENCODING` may name UTF-8, a known error handler, which valid text never reaches, or both.
 * - `PYTHONCOERCECLOCALE=warn` may print a notice; its other values change nothing here.
 * - Any other variable of Python, even an empty one, may print a diagnostic or stop Python, unless
 *   it is known not to.
 */
export function pythonOutputIsUtf8(env: Env): boolean {
  const mode = env.PYTHONUTF8 ?? "";
  if (Object.keys(env).some((name) => LOUD_PYTHON.test(name))) return false;
  if (!HASH_SEED.test(env.PYTHONHASHSEED ?? "")) return false;
  if (!UTF8_CODEC.test(env.PYTHONIOENCODING ?? "") || env.PYTHONCOERCECLOCALE === "warn")
    return false;
  return mode === "1" || (mode === "" && UTF8_LOCALE.test(localeOf(env)));
}

/** Non-ASCII output is the oracle's bytes only where Python also writes UTF-8. */
export function printable(stdout: string, env: Env): string {
  if (ASCII.test(stdout)) return stdout;
  if (env.PYTHONUTF8 === "0" || !UTF8_LOCALE.test(localeOf(env)))
    deferNow("non-ASCII output outside a UTF-8 locale");
  return stdout;
}
