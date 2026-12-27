import { pythonRegex } from "../../parity/regex.ts";
import { deferNow } from "../selection/types.ts";
import { codexListing } from "./codex-listing.ts";
import { coverage, readPages, t3Rows, type Fault, type Json } from "./listing.ts";
import { parseJson, readText } from "./read.ts";

export type Listing = { rows: Json[]; notes: string[]; reach: string | undefined };

const uncertainJson = pythonRegex(String.raw`\b(?:NaN|Infinity)\b|[0-9]{640}`);

function malformedPage(text: string): undefined {
  // Python accepts non-standard constants and can fail on large numbers or nesting before syntax.
  let opens = 0;
  for (const char of text) {
    if ((char === "{" || char === "[") && ++opens > 100) deferNow("input is not plain JSON");
  }
  if (uncertainJson.test(text)) deferNow("input is not plain JSON");
  return undefined;
}

export function snapshotListing(harness: string, paths: string[], max: number): Listing | Fault {
  if (harness === "codex") return codexListing(paths);
  const pages = readPages(paths, (path) => parseJson(readText(path), malformedPage));
  if ("fault" in pages) return pages;
  return { rows: t3Rows(pages, true, max), notes: [], reach: coverage(pages) };
}
