// review-pack CLI flags for the sieve and the read-only lineage section, plus the command flow.
import { lstatSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";

import { pythonRegex } from "../parity/regex.ts";
import type { HermeticRange } from "./hermetic-git.ts";
import {
  formatLineage,
  printable,
  readLineage,
  type LineageRequest,
  type LineageSection,
} from "./lineage-section.ts";
import { buildReviewPack, type PackInput, type ReviewPack } from "./pack.ts";
import { runReviewSieve, type SieveInput, type SieveResult } from "./sieve.ts";

const many = { type: "string", multiple: true } as const;

/** `parseArgs` options that review-pack adds; scalar flags too, so a repeat is rejected, not dropped. */
export const reviewPackFlags = {
  "generated-globs": many,
  "parity-pairs": many,
  "concurrency-layers": many,
  "state-db": many,
  out: many,
  repo: many,
  pr: many,
  "linked-issue": many,
} as const;

type FlagValues = { readonly [Flag in keyof typeof reviewPackFlags]?: string[] };
type SieveFlags = Pick<SieveInput, "generatedGlobs" | "parityPairs" | "concurrencyLayers">;
type ReviewPackFlags = { out: string | undefined; sieve: SieveFlags; lineage?: LineageRequest };
type RunOptions = {
  readonly json: boolean;
  readonly sieveOnly: boolean;
  /** The range base and head name, pinned when the patch was read; undefined for a --diff file. */
  readonly gitRange: HermeticRange | undefined;
  /** Read only when the pack is built, so --sieve-only never opens the range-diff file. */
  readonly rangeDiff?: () => readonly string[];
};

const control = pythonRegex(String.raw`[\x00-\x1f\x7f-\x9f\u2028\u2029]`);
const spaceOrControl = pythonRegex(String.raw`[\s\x00-\x1f\x7f-\x9f\u2028\u2029]`);
const suffixSeparator = pythonRegex("[,|]");
// No "\" or ":" (not repository-relative), and no syntax another glob dialect reads differently
// (classes, braces, a leading "!", extglobs): the matcher implements only "*", "**" and "?".
const globReject = pythonRegex(String.raw`[\\:\[\]{}]|^!|[?*+@!]\(`);
// Suffixes match literally (endsWith), so path, escape and glob characters could never match.
const suffixMeta = pythonRegex(String.raw`[/\\*?\[\]]`);
// `\Z`, not `$`: Python `$` also matches before a trailing newline.
const layerName = pythonRegex(String.raw`^[A-Za-z][A-Za-z0-9_-]*\Z`);
const shown = (value: string) => ` (got ${JSON.stringify(value)})`;

function generatedGlob(value: string): string {
  if (
    value.trim() !== value ||
    globReject.test(value) ||
    control.test(value) ||
    value.split("/").some((segment) => segment === "" || segment === "." || segment === "..")
  )
    throw new Error(
      `--generated-globs expects a repository-relative glob whose only wildcards are "*", "**" and "?", without empty, "." or ".." segments, "\\", ":", "[", "]", "{", "}", a leading "!", extglobs such as "@(", surrounding spaces, or control characters${shown(value)}`,
    );
  return value;
}

function suffixes(side: string): string[] | undefined {
  const tokens = side.split(suffixSeparator).map((token) => token.trim());
  return tokens.every(
    (token) => token !== "" && !suffixMeta.test(token) && !spaceOrControl.test(token),
  )
    ? tokens
    : undefined;
}

function parityPair(value: string): readonly [string, string] {
  const sides = value.split(":").map(suffixes);
  const [left, right] = sides;
  const lower = (tokens: readonly string[]) => tokens.map((token) => token.toLowerCase());
  // Check the raw value: trim() would drop a trailing newline or tab before validation.
  if (
    control.test(value) ||
    sides.length !== 2 ||
    !left ||
    !right ||
    lower(left).some((t) => lower(right).includes(t))
  )
    throw new Error(
      `--parity-pairs expects LEFT:RIGHT suffix lists such as .py:.ts or .py:.mts,.ts, with distinct non-empty suffixes and no "/", "\\", "*", "?", "[", "]", spaces, or control characters${shown(value)}`,
    );
  return [left.join(","), right.join(",")];
}

function concurrencyLayers(values: readonly string[]): Record<string, string[]> {
  const layers = new Map<string, string[]>();
  for (const value of values) {
    const equals = value.indexOf("=");
    const name = value.slice(0, Math.max(equals, 0));
    const keywords = value
      .slice(equals + 1)
      .split(",")
      .map((keyword) => keyword.trim());
    if (control.test(value) || !layerName.test(name) || keywords.some((keyword) => keyword === ""))
      throw new Error(
        `--concurrency-layers expects NAME=KEYWORD[,KEYWORD...] with a letter-first name of letters, digits, "_" or "-" and non-empty keywords without control characters${shown(value)}`,
      );
    if (layers.has(name))
      throw new Error(
        `--concurrency-layers names each layer once (repeated ${JSON.stringify(name)})`,
      );
    layers.set(name, keywords);
  }
  return Object.fromEntries(layers);
}

function once(values: FlagValues, flag: "repo" | "pr" | "state-db" | "out"): string | undefined {
  const given = values[flag];
  if (given !== undefined && given.length > 1) throw new Error(`--${flag} takes one value`);
  return given?.[0];
}

function lineageRequest(values: FlagValues): { lineage?: LineageRequest } {
  const [repo, pr, stateDb] = [once(values, "repo"), once(values, "pr"), once(values, "state-db")];
  const issues = values["linked-issue"];
  if ([repo, pr, stateDb, issues].every((value) => value === undefined)) return {};
  if (repo === undefined || pr === undefined)
    throw new Error("Pass --repo and --pr together to read PR lineage");
  const texts: [string, string][] = [
    ["--repo", repo],
    ["--pr", pr],
    ...(issues ?? []).map((issue): [string, string] => ["--linked-issue", issue]),
  ];
  for (const [flag, value] of texts)
    if (value === "" || spaceOrControl.test(value))
      throw new Error(`${flag} expects non-empty text without spaces or control characters`);
  if (stateDb !== undefined && (stateDb === "" || control.test(stateDb)))
    throw new Error("--state-db expects a file path without control characters");
  return {
    lineage: {
      repo,
      prRef: pr,
      linkedIssues: issues ?? [],
      ...(stateDb === undefined ? {} : { stateDb }),
    },
  };
}

/** Validates every added flag before review-pack reads a diff; throws on invalid input (exit 2). */
export function parseReviewPackFlags(values: FlagValues): ReviewPackFlags {
  const generated = values["generated-globs"]?.map(generatedGlob);
  const pairs = values["parity-pairs"]?.map(parityPair);
  const layers = values["concurrency-layers"];
  return {
    out: once(values, "out"),
    sieve: {
      ...(generated === undefined ? {} : { generatedGlobs: generated }),
      ...(pairs === undefined ? {} : { parityPairs: pairs }),
      ...(layers === undefined ? {} : { concurrencyLayers: concurrencyLayers(layers) }),
    },
    ...lineageRequest(values),
  };
}

function render(
  sieve: SieveResult,
  pack: ReviewPack | undefined,
  lineage: LineageSection | undefined,
  json: boolean,
): string {
  const section = lineage === undefined ? {} : { lineage };
  if (json)
    return JSON.stringify(
      pack === undefined ? { ...sieve, ...section } : { sieve, pack, ...section },
    );
  return [
    sieve.pass ? "Review sieve passed." : "Review sieve found blockers.",
    ...[...sieve.blockers, ...sieve.warnings].map((finding) =>
      printable(
        `${finding.severity} ${finding.rule}${finding.file !== undefined ? ` (${finding.file}${finding.line === undefined ? "" : `:${finding.line}`})` : ""}: ${finding.message}`,
      ),
    ),
    ...(lineage === undefined ? [] : formatLineage(lineage)),
    ...(pack === undefined ? [] : [pack.markdown.trimEnd()]),
  ].join("\n");
}

/** Runs the sieve, the read-only lineage section, then the optional pack with the files the
 * lineage carries collapsed; exits 1 only on blockers. */
export function runReviewPack(
  input: Omit<PackInput, "rangeDiffLines" | "certified">,
  flags: ReviewPackFlags,
  options: RunOptions,
): { output: string; status: 0 | 1 } {
  const { base, head, files } = input;
  const sieve = runReviewSieve({ base, head, files, ...flags.sieve });
  const git = options.gitRange;
  const range = git === undefined ? undefined : { base, head, git };
  const paths = options.sieveOnly ? undefined : files.map((file) => file.path);
  const lineage = readLineage(flags.lineage, range, paths);
  const carry = lineage?.status === "inferred" ? lineage.carry : null;
  const certified = carry?.status === "checked" ? { certified: carry.certified } : {};
  const lines = options.sieveOnly ? undefined : options.rangeDiff?.();
  const pack = options.sieveOnly
    ? undefined
    : buildReviewPack({
        ...input,
        ...certified,
        ...(lines === undefined ? {} : { rangeDiffLines: lines }),
      });
  return { output: render(sieve, pack, lineage, options.json), status: sieve.pass ? 0 : 1 };
}

export function writePack(path: string, output: string): void {
  try {
    const segments = path.split(sep);
    if (!path || segments.includes("..") || path.endsWith(sep) || segments.at(-1) === ".")
      throw new Error("invalid path");
    const target = resolve(path);
    const parent = dirname(target);
    for (let dir = parent; ; dir = dirname(dir)) {
      if (!lstatSync(dir).isDirectory()) throw new Error("unsafe parent");
      if (dir === dirname(dir)) break;
    }
    const existing = lstatSync(target, { throwIfNoEntry: false });
    if (existing !== undefined && !existing.isFile()) throw new Error("unsafe target");

    const staging = mkdtempSync(join(parent, ".review-pack-"));
    try {
      const file = join(staging, "output");
      writeFileSync(file, output + "\n", { flag: "wx", mode: 0o600 });
      renameSync(file, target);
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
  } catch {
    throw new Error("--out: use a writable regular file without symlinks or '..' segments");
  }
}
