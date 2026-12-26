import { pythonRegex } from "../parity/regex.ts";
import { UnsupportedBacklog, type Row } from "./identity.ts";

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const special = pythonRegex(String.raw`"(?:[^"\\]|\\.)*"|(?:-?Infinity|NaN)`, "g");

export function strictUtf8(bytes: Uint8Array): string {
  return utf8.decode(bytes);
}

export function mapping(value: unknown): Row | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Row)
    : null;
}

export function sourceJson(text: string): Row | null {
  try {
    return mapping(JSON.parse(text));
  } catch {
    // Python admits these literals. A malformed row still has no parse after replacement.
    const substituted = text.replaceAll(special, (token) =>
      token.startsWith('"') ? token : "null",
    );
    if (substituted !== text) {
      let parsed: Row | null = null;
      try {
        parsed = mapping(JSON.parse(substituted));
      } catch {
        return null;
      }
      if (parsed !== null) throw new UnsupportedBacklog("nonstandard Python JSON numbers");
    }
    return null;
  }
}
