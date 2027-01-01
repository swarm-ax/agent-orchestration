// How Python's `probe` prints names and paths it reads from account settings.
import { pyRepr } from "../../core/policy-text.ts";
import { printableAnswer } from "../landing/forge/forge-text.ts";
import { deferNow } from "../shared/result.ts";

export const cpLen = (text: string): number => Array.from(text).length;

/** `text.isprintable()`; a character whose answer depends on Python's Unicode version defers. */
export const isPyPrintable = (text: string): boolean =>
  printableAnswer(text, true) ?? deferNow("fast-tier");

/** `ascii(text)[1:-1]`. */
export function pyAsciiInner(text: string): string {
  let out = "";
  for (const char of pyRepr(text).slice(1, -1)) {
    const code = char.codePointAt(0) ?? 0;
    const hex = code.toString(16);
    if (code < 0x80) out += char;
    else if (code < 0x100) out += `\\x${hex}`;
    else out += code < 0x10000 ? `\\u${hex.padStart(4, "0")}` : `\\U${hex.padStart(8, "0")}`;
  }
  return out;
}

/** `_shown(text, max)`. */
export const pyShown = (text: string, max: number): string =>
  cpLen(text) <= max
    ? text
    : `${Array.from(text)
        .slice(0, max - 1)
        .join("")}…`;

/** Python truncates after escaping. If both renderings agree, the Unicode
 * version cannot affect the displayed field. */
export function profileLabel(profile: string): string | undefined {
  const printable = printableAnswer(profile, true);
  const plain = pyShown(profile, 50);
  if (printable === true) return plain;
  const escaped = pyShown(pyAsciiInner(profile), 50);
  if (printable === false || plain === escaped) return escaped;
  return undefined;
}
