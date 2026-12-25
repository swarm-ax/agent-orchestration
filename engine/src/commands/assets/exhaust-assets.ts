import type { YamlMap } from "../../core/entry.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { deferNow } from "../shared/result.ts";
import { admitAssetsMapping } from "./admit.ts";
import { prepareAssetsLines } from "./provider-edit.ts";

export { shellQuote } from "../../commands-dispatch/pycompat.ts";
export { resolvePoolId } from "./admit.ts";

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
        const integral = raw.startsWith("-") && Number(raw) === 0 ? "-0" : String(Number(raw));
        return `${prefix}"${integral}.0"${MARK}${raw}${tail}`;
      });
    })
    .join("\n");
  return prepareAssetsLines(encoded, now);
}

export const planAssets = (lines: readonly string[]): YamlMap =>
  admitAssetsMapping(lines.join("\n"));
export const restoreSamples = (lines: readonly string[]): string[] =>
  lines.map((line) => line.replace(QUOTED, "$1$2"));
