import { pythonRegex } from "../../parity/regex.ts";
import { deferNow } from "../shared/result.ts";
import { prepareAssetsLines } from "./provider-edit.ts";

export { shellQuote } from "../../commands-dispatch/pycompat.ts";
export { admitAssetsMapping, resolvePoolId } from "./admit.ts";
export { parseExhaustArgs, type ExhaustArgs } from "./exhaust-args.ts";

const FLOAT = pythonRegex(
  String.raw`^( +(?:- )?used_percent:[ \t]*)(-?[0-9]+\.0+)([ \t]*(?:#.*)?)\Z`,
);
const MARK = " # ao-exhaust-float:";
const QUOTED = pythonRegex(
  String.raw`^( +(?:- )?used_percent:[ \t]*)"-?[0-9]+\.0" # ao-exhaust-float:(-?[0-9]+\.0+)`,
);

// Quoting lets the editor admit probe percentages without dropping the Python float spelling.
export function prepareExhaustLines(content: string | undefined, now: string): string[] {
  const encoded = content
    ?.split("\n")
    .map((line) => {
      if (line.includes(MARK)) deferNow("reserved sample annotation in assets");
      return line.replace(FLOAT, (_, prefix: string, raw: string, tail: string) => {
        const value = Number(raw);
        if (!Number.isSafeInteger(value))
          deferNow("sample percentage is outside safe integer range");
        const integral = Object.is(value, -0) ? "-0" : String(value);
        return `${prefix}"${integral}.0"${MARK}${raw}${tail}`;
      });
    })
    .join("\n");
  return prepareAssetsLines(encoded, now);
}

export const restoreSamples = (lines: readonly string[]): string[] =>
  lines.map((line) => line.replace(QUOTED, "$1$2"));
