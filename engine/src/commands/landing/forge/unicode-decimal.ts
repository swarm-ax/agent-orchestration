import { pythonRegex } from "../../../parity/regex.ts";

const DIGIT = pythonRegex(String.raw`\p{Nd}`);
const OTHER_DIGITS = pythonRegex(String.raw`(?![0-9])\p{Nd}`, "g");

/** Python numeric parsers map decimal digits to ASCII. Unicode Nd consists of
 * ordered groups of ten digits, sometimes contiguous across scripts. */
export function decimalDigits(text: string): string {
  return text.replace(OTHER_DIGITS, (digit) => {
    const point = digit.codePointAt(0) ?? 0;
    let first = point;
    while (DIGIT.test(String.fromCodePoint(first - 1))) first--;
    return String((point - first) % 10);
  });
}
