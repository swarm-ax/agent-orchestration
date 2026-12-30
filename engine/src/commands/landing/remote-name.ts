// Surrogate-escaped Git remote names (`orch_gate_target.py`: `_remote_names`, `_shown_remote`,
// `_shell_word`, `_renamed`). Git accepts non-UTF-8 remote names; invalid bytes stay as U+DC80..U+DCFF
// so listing them never drops other remotes and rename fixes quote the exact raw bytes.
import { shellQuote } from "../../commands-dispatch/pycompat.ts";
import { pythonRegex } from "../../parity/regex.ts";

const encoder = new TextEncoder();
const NON_WORD_RE = pythonRegex(String.raw`[^\w.-]+`, "g");

const isCont = (b: number): boolean => (b & 0xc0) === 0x80;

function decode2(bytes: Uint8Array, i: number, b0: number): string | null {
  if (i + 1 >= bytes.length) return null;
  const b1 = bytes[i + 1] ?? 0;
  return isCont(b1) ? String.fromCodePoint(((b0 & 0x1f) << 6) | (b1 & 0x3f)) : null;
}

function decode3(bytes: Uint8Array, i: number, b0: number): string | null {
  if (i + 2 >= bytes.length) return null;
  const b1 = bytes[i + 1] ?? 0;
  const b2 = bytes[i + 2] ?? 0;
  if (!isCont(b1) || !isCont(b2)) return null;
  if ((b0 === 0xe0 && b1 < 0xa0) || (b0 === 0xed && b1 >= 0xa0)) return null;
  return String.fromCodePoint(((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f));
}

function decode4(bytes: Uint8Array, i: number, b0: number): string | null {
  if (i + 3 >= bytes.length) return null;
  const b1 = bytes[i + 1] ?? 0;
  const b2 = bytes[i + 2] ?? 0;
  const b3 = bytes[i + 3] ?? 0;
  if (!isCont(b1) || !isCont(b2) || !isCont(b3)) return null;
  if ((b0 === 0xf0 && b1 < 0x90) || (b0 === 0xf4 && b1 >= 0x90)) return null;
  return String.fromCodePoint(
    ((b0 & 0x07) << 18) | ((b1 & 0x3f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f),
  );
}

function decodeAt(bytes: Uint8Array, i: number): readonly [string, number] {
  const b0 = bytes[i] ?? 0;
  if (b0 < 0x80) return [String.fromCharCode(b0), 1];
  if (b0 >= 0xc2 && b0 <= 0xdf) {
    const ch = decode2(bytes, i, b0);
    if (ch !== null) return [ch, 2];
  } else if (b0 >= 0xe0 && b0 <= 0xef) {
    const ch = decode3(bytes, i, b0);
    if (ch !== null) return [ch, 3];
  } else if (b0 >= 0xf0 && b0 <= 0xf4) {
    const ch = decode4(bytes, i, b0);
    if (ch !== null) return [ch, 4];
  }
  return [String.fromCharCode(0xdc00 + b0), 1];
}

/** Decode bytes as UTF-8 with Python's `surrogateescape` (invalid bytes `0x80..0xff` -> `U+DC80..U+DCFF`). */
export function surrogateEscapeDecode(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length;) {
    const [ch, step] = decodeAt(bytes, i);
    out += ch;
    i += step;
  }
  return out;
}

/** True when `text` has a lone surrogate outside `U+DC80..U+DCFF` (Python's `os.fsencode` rejects it). */
export function hasNonEscapeSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
        continue;
      }
      return true;
    }
    if (code >= 0xdc00 && code < 0xdc80) return true;
  }
  return false;
}

function fsEncode(name: string): Uint8Array {
  const bytes: number[] = [];
  for (let i = 0; i < name.length; i += 1) {
    const code = name.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < name.length) {
      const next = name.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        for (const b of encoder.encode(name.slice(i, i + 2))) bytes.push(b);
        i += 1;
        continue;
      }
    }
    if (code >= 0xdc80 && code <= 0xdcff) {
      bytes.push(code - 0xdc00);
      continue;
    }
    for (const b of encoder.encode(name.charAt(i))) bytes.push(b);
  }
  return Uint8Array.from(bytes);
}

/** `_shown_remote`: show a remote name, escaping surrogate-escaped bytes as `\xNN`. */
export function shownRemote(name: string): string {
  let out = "";
  for (let i = 0; i < name.length; i += 1) {
    const code = name.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < name.length) {
      const next = name.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += name.slice(i, i + 2);
        i += 1;
        continue;
      }
    }
    if (code >= 0xdc80 && code <= 0xdcff) {
      out += `\\x${(code - 0xdc00).toString(16).padStart(2, "0")}`;
      continue;
    }
    out += name.charAt(i);
  }
  return out;
}

const isSafeOctalLiteral = (b: number): boolean =>
  (b >= 0x30 && b <= 0x39) ||
  (b >= 0x41 && b <= 0x5a) ||
  (b >= 0x61 && b <= 0x7a) ||
  b === 0x2d ||
  b === 0x5f ||
  b === 0x2e;

/** `_shell_word`: POSIX shell word; non-UTF-8 bytes are spelled in octal inside `printf`. */
export function shellWord(name: string): string {
  if (name.isWellFormed()) return shellQuote(name);
  let octal = "";
  for (const b of fsEncode(name))
    octal += isSafeOctalLiteral(b) ? String.fromCharCode(b) : `\\${b.toString(8).padStart(3, "0")}`;
  return `"$(printf '${octal}')"`;
}

function stripDotsAndDashes(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && (text[start] === "." || text[start] === "-")) start += 1;
  while (end > start && (text[end - 1] === "." || text[end - 1] === "-")) end -= 1;
  return text.slice(start, end);
}

/** `_renamed`: suggest a UTF-8 name for a remote that no other remote in `names` uses. */
export function renamedRemote(name: string, names: readonly string[]): string {
  let utf8Only = "";
  for (let i = 0; i < name.length; i += 1) {
    const code = name.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < name.length) {
      const next = name.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        utf8Only += name.slice(i, i + 2);
        i += 1;
        continue;
      }
    }
    if (code >= 0xdc80 && code <= 0xdcff) continue;
    utf8Only += name.charAt(i);
  }
  const stem = stripDotsAndDashes(utf8Only.replaceAll(NON_WORD_RE, "")) || "remote";
  let candidate = stem;
  let suffix = 1;
  while (names.includes(candidate)) {
    suffix += 1;
    candidate = `${stem}-${suffix}`;
  }
  return candidate;
}
