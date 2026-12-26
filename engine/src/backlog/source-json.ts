import { pythonRegex } from "../parity/regex.ts";
import { UnsupportedBacklog, type Row } from "./identity.ts";

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const tokens = pythonRegex(
  String.raw`"(?:[^"\\]|\\.)*"|[{}\[\]]|-?(?:Infinity|[0-9]+(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)|NaN`,
  "g",
);

export function strictUtf8(bytes: Uint8Array): string {
  return utf8.decode(bytes);
}

export function mapping(value: unknown): Row | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Row)
    : null;
}

function parse(text: string): Row | null {
  try {
    return mapping(JSON.parse(text));
  } catch {
    // Python admits these literals. A malformed row still has no parse after replacement.
    const substituted = text.replaceAll(tokens, (token) =>
      token === "NaN" || token === "Infinity" || token === "-Infinity" ? "null" : token,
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

function checkNumber(token: string): void {
  const value = Number(token);
  // Python distinguishes decimal/exponent floats from int tokens, and its integer digit
  // limit can be configured. Reject every unsafe int without depending on that setting.
  if (!Number.isFinite(value)) throw new UnsupportedBacklog("nonfinite JSON number");
  if (!token.includes(".") && !token.toLowerCase().includes("e") && !Number.isSafeInteger(value))
    throw new UnsupportedBacklog("JSON integer outside the safe range");
}

export function sourceJson(text: string): Row | null {
  const row = parse(text);
  if (row === null) return null;
  let depth = 0,
    negativeZero = false;
  for (const [token] of text.matchAll(tokens)) {
    if (token === "{" || token === "[") {
      if (++depth > 256) throw new UnsupportedBacklog("JSON nesting outside the supported range");
    } else if (token === "}" || token === "]") depth--;
    else if (token === "-0") negativeZero = true;
    else if (!token.startsWith('"')) checkNumber(token);
  }
  // Python's int parser normalizes -0; decimal -0.0 still has its floating-point sign.
  return negativeZero
    ? parse(text.replaceAll(tokens, (token) => (token === "-0" ? "0" : token)))
    : row;
}
