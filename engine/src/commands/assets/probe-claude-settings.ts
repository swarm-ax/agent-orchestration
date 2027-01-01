// json.load(binary_file) for Claude settings. Only an ASCII property name and
// the boolean true are observable. A surrogate can never form part of either.
import { JsonDecodeError } from "../landing/forge/errors.ts";
import { isDict, JsonIntegerLimit, pyJsonLoadsLenient } from "../landing/forge/py-json.ts";

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function decodeUtf8(bytes: Buffer): string {
  // Python decodes JSON bytes with surrogatepass. Replace only complete UTF-8
  // encodings of surrogate code points. The fatal decoder checks all other bytes.
  let copy: Uint8Array | undefined;
  for (let i = 0; i + 2 < bytes.length; i++) {
    if (bytes[i] !== 0xed) continue;
    const second = bytes[i + 1] ?? 0;
    const third = bytes[i + 2] ?? 0;
    if (second >= 0xa0 && second <= 0xbf && third >= 0x80 && third <= 0xbf) {
      copy ??= Uint8Array.from(bytes);
      copy[i] = 0xef;
      copy[i + 1] = 0xbf;
      copy[i + 2] = 0xbd;
    }
  }
  const text = utf8.decode(copy ?? bytes);
  return text.startsWith("\uFEFF") ? text.slice(1) : text;
}

function wide(view: DataView, width: number, little: boolean, start: number): string {
  if (view.byteLength % width !== 0) return "";
  const chars: string[] = [];
  for (let at = start; at < view.byteLength; at += width) {
    const code = width === 4 ? view.getUint32(at, little) : view.getUint16(at, little);
    if (code > 0x10ffff) return "";
    chars.push(code >= 0xd800 && code <= 0xdfff ? "\uFFFD" : String.fromCodePoint(code));
  }
  return chars.join("");
}

/** Python json.detect_encoding checks four-byte signatures before two-byte signatures. */
function decode(bytes: Buffer): string {
  if (bytes.length < 4) return ""; // Cannot contain an object setting fastMode.
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const first = view.getUint32(0);
  if (first === 0xfffe0000) return wide(view, 4, true, 4);
  if (first === 0xfeff) return wide(view, 4, false, 4);
  const pair = view.getUint16(0);
  if (pair === 0xfffe) return wide(view, 2, true, 2);
  if (pair === 0xfeff) return wide(view, 2, false, 2);
  if (bytes[0] === 0) return wide(view, bytes[1] === 0 ? 4 : 2, false, 0);
  if (bytes[1] === 0) return wide(view, view.getUint16(2) === 0 ? 4 : 2, true, 0);
  return decodeUtf8(bytes);
}

/** Invalid documents skip this account. Uncertain reader limits must defer. */
export function claudeFastMode(bytes: Buffer): boolean | undefined {
  let text: string;
  try {
    text = decode(bytes);
  } catch {
    return false; // UnicodeDecodeError
  }
  try {
    const parsed = pyJsonLoadsLenient(text);
    return isDict(parsed) && parsed.get("fastMode") === true;
  } catch (error) {
    if (error instanceof JsonDecodeError) return false;
    // The shared reader uses the same 4,300 decimal digit limit as the frozen oracle.
    if (error instanceof JsonIntegerLimit) return false;
    return undefined;
  }
}
