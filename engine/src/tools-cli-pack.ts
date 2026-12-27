import { parseArgs } from "node:util";

import { pythonRegex } from "./parity/regex.ts";
import {
  parseReviewPackFlags,
  reviewPackFlags,
  runReviewPack,
  writePack,
} from "./review-pack/cli.ts";
import { gitRange, parseUnifiedDiff } from "./tools-cli-diff.ts";
import { integer, readFile } from "./tools-cli-input.ts";

const string = { type: "string" } as const;
const boolean = { type: "boolean" } as const;
const common = { json: boolean, help: { ...boolean, short: "h" } } as const;
export const reviewPackUsage = [
  "Usage: review-pack (--diff FILE | --base SHA --head SHA) [--range-diff FILE]",
  "                   [--high-risk GLOB]... [--max-bytes N] [--sieve-only] [--json] [--out FILE]",
  "                   [--generated-globs GLOB]... [--parity-pairs .py:.ts]...",
  "                   [--concurrency-layers NAME=KW[,KW]]... (custom layers replace the defaults)",
  "                   [--repo R --pr REF [--linked-issue ID]... [--state-db PATH]]",
  "Exits 1 on sieve blockers and 2 on invalid input. Lineage is read-only and never sets the exit.",
].join("\n");

function readDiff(file: string | undefined, base: string | undefined, head: string | undefined) {
  if (file !== undefined && base === undefined && head === undefined) {
    const patch = readFile(file, "--diff");
    return { patch, base: "patch-base", head: "patch-head", range: undefined };
  }
  if (file !== undefined || base === undefined || head === undefined)
    throw new Error("Pass either --diff FILE or both --base SHA and --head SHA");
  const range = gitRange(base, head);
  return { patch: range.patch(), base, head, range };
}

function reviewPack(args: string[]): number {
  const { values } = parseArgs({
    args,
    options: {
      ...common,
      diff: string,
      base: string,
      head: string,
      "range-diff": string,
      "high-risk": { ...string, multiple: true },
      "max-bytes": string,
      "sieve-only": boolean,
      ...reviewPackFlags,
    },
  });
  if (values.help === true) {
    console.log(reviewPackUsage);
    return 0;
  }
  const budget = integer("maxBytes", values["max-bytes"]);
  const flags = parseReviewPackFlags(values);
  const { patch, base, head, range: git } = readDiff(values.diff, values.base, values.head);
  const range = values["range-diff"];
  const { output, status } = runReviewPack(
    {
      base,
      head,
      files: parseUnifiedDiff(patch),
      ...budget,
      highRiskGlobs: values["high-risk"] ?? [],
    },
    flags,
    {
      json: values.json === true,
      sieveOnly: values["sieve-only"] === true,
      gitRange: git,
      ...(range === undefined
        ? {}
        : {
            rangeDiff: () => readFile(range, "--range-diff").split(pythonRegex(String.raw`\r?\n`)),
          }),
    },
  );
  if (flags.out === undefined) console.log(output);
  else writePack(flags.out, output);
  return status;
}

export function runReviewPackCli(args: string[]): number {
  try {
    return reviewPack(args);
  } catch (error) {
    const message = (error instanceof Error ? error.message : String(error))
      .replaceAll("\r", " ")
      .replaceAll("\n", " ");
    console.error(`${message}; action: see review-pack --help`);
    return 2;
  }
}
