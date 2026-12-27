import { pythonRegex } from "../parity/regex.ts";
import type { ReviewFile, ReviewLine, SieveFinding } from "./sieve.ts";

const DEFAULT_SIZE_BUDGET_LOC = 800;
const docPath = pythonRegex("(?:^|/)(?:docs?|documentation)(?:/|$)|\\.(?:md|mdx|rst|adoc)$", "i");
const standardGenerated = pythonRegex(
  "(?:^|/)(?:go\\.sum|[^/]*-lock\\.[^/]+|[^/]+\\.lock(?:file)?|[^/]+\\.pb\\.[^/]+|[^/]+\\.generated\\.[^/]+|[^/]+\\.min\\.[^/]+|[^/]+\\.snap)$",
  "i",
);
const hashCommentPath = pythonRegex("\\.(?:pyi?|sh|bash|zsh|rb|ya?ml|toml|r|pl)$", "i");
const dashCommentPath = pythonRegex("\\.(?:sql|lua|l?hs|ada|vhdl?)$", "i");
const nonJsCommentPath = pythonRegex(
  "\\.(?:sh|bash|zsh|rb|ya?ml|toml|r|pl|sql|lua|l?hs|ada|vhdl?|rs)$",
  "i",
);
const debugSuppression = pythonRegex(String.raw`(?:^|\s)review-sieve: allow-debug(?:\s|$)`);
const rustLifetime = pythonRegex("^'[A-Za-z_][A-Za-z0-9_]*");
const contextDelimiter = pythonRegex("^(`|\x22{3}|''')\\s*[;,)]*$");
const regexLiteral = pythonRegex(String.raw`^/(?:\\.|\[(?:\\.|[^\\\]])*\]|[^/\\\[])+/[a-z]*`);
const regexPrefix = pythonRegex(
  String.raw`(?:^|[=(\[{:;,!?&|~^%*/<>+\-]|\b(?:return|throw|yield|case))\s*$`,
);

const DEFAULT_CONCURRENCY_LAYERS = [
  { name: "cache", pattern: pythonRegex("(?:cache|stale|\\bttl\\b|\\bswr\\b|\\betag\\b)", "i") },
  {
    name: "coordination",
    pattern: pythonRegex(
      "(?:semaphore|singleflight|coalesc|mutex|\\block\\b|barrier|inflight)",
      "i",
    ),
  },
  {
    name: "cancellation",
    pattern: pythonRegex("(?:abortcontroller|abortsignal|promise\\.race|cancel)", "i"),
  },
] as const;

export interface HeuristicInput {
  files: readonly ReviewFile[];
  sizeBudgetLoc?: number;
  parityPairs?: readonly (readonly [string, string])[];
  generatedGlobs?: readonly string[];
  concurrencyLayers?: Readonly<Record<string, readonly string[]>>;
}

function warning(rule: string, message: string): SieveFinding {
  return { rule, message, severity: "warning" };
}

const REGEX_META = "^$.*+?()[]{}|\\";
const suffixSepPattern = pythonRegex("[,|]");

function escapeRegExp(value: string): string {
  let out = "";
  for (const ch of value) {
    out += REGEX_META.includes(ch) ? `\\${ch}` : ch;
  }
  return out;
}

// The old scan's tokens: wildcards, and code points matched as by the `u` and `i` regex.
const globWildcard = pythonRegex(String.raw`(\*\*/|\*\*|[*?])`);
const literal = (ch: string): string | RegExp => pythonRegex(`^${escapeRegExp(ch)}$`, "i");
const globTokens = (glob: string) =>
  glob
    .split(globWildcard)
    .flatMap((part, i) => (i % 2 === 1 ? part : Array.from(part).map(literal)));

// Dynamic programming over (token, code point), linear where the regex could backtrack: `*` and
// `?` stay in a segment, `**` and a `**/` before its "/" (`inner`) on one line; `$` allows "\n".
function globMatches(glob: string, path: string): boolean {
  const [tokens, chars] = [globTokens(glob), Array.from(path)];
  let [next, nextInner]: [boolean[], boolean[]] = [[], []];
  for (let i = chars.length; i >= 0; i--) {
    const ch = chars[i];
    const [match, inner]: [boolean[], boolean[]] = [[], []];
    match[tokens.length] = i === chars.length || (i === chars.length - 1 && ch === "\n");
    for (let t = tokens.length - 1; t >= 0; t--) {
      const token = tokens[t] ?? "?";
      const fits =
        ch !== undefined &&
        (token instanceof RegExp ? token.test(ch) : ch !== (token.length > 1 ? "\n" : "/"));
      const advance = fits && next[t + 1] === true;
      inner[t] = token === "**/" && fits && ((ch === "/" && advance) || nextInner[t] === true);
      const loop = token === "**/" ? inner[t] === true : fits && next[t] === true;
      match[t] = token instanceof RegExp || token === "?" ? advance : match[t + 1] === true || loop;
    }
    [next, nextInner] = [match, inner];
  }
  return next[0] === true;
}

export function isGeneratedOrLockfile(path: string, generatedGlobs?: readonly string[]): boolean {
  if (standardGenerated.test(path)) return true;
  if (!generatedGlobs || generatedGlobs.length === 0) return false;
  return generatedGlobs.some((glob) => globMatches(glob, path));
}

function isVectorFixture(path: string): boolean {
  if (docPath.test(path)) return false;
  const lower = path.toLowerCase();
  return lower.includes("vector") && lower.endsWith(".json");
}

function matchesSuffixSpec(lowerPath: string, spec: string): boolean {
  for (const raw of spec.split(suffixSepPattern)) {
    const suffix = raw.trim().toLowerCase();
    if (suffix !== "" && lowerPath.endsWith(suffix)) return true;
  }
  return false;
}

function buildLayerMatchers(
  custom: Readonly<Record<string, readonly string[]>> | undefined,
): readonly { name: string; pattern: RegExp }[] {
  if (!custom) return DEFAULT_CONCURRENCY_LAYERS;
  const layers: { name: string; pattern: RegExp }[] = [];
  for (const [name, keywords] of Object.entries(custom)) {
    const escaped = keywords
      .map((k) => k.trim())
      .filter((k) => k !== "")
      .map(escapeRegExp);
    if (escaped.length === 0) continue;
    layers.push({ name, pattern: pythonRegex(`(?:${escaped.join("|")})`, "i") });
  }
  return layers;
}

function matchRustLifetime(text: string, offset: number, isRust: boolean): number {
  const match = rustLifetime.exec(text.slice(offset))?.[0];
  if (match === undefined || match === "") return 0;
  if (text[offset + match.length] === "'") return 0;
  if (isRust) return match.length;
  return text.indexOf("'", offset + 1) === -1 ? match.length : 0;
}

type StripState = {
  delimiter: { active: string | undefined };
  isHash: boolean;
  isDash: boolean;
  isRust: boolean;
};

export function isNonJsCommentFile(path: string): boolean {
  return nonJsCommentPath.test(path);
}

type StepResult = { step: number; stop?: boolean; emit?: string; commentTail?: string };

function commentStartStep(text: string, offset: number, state: StripState): StepResult | undefined {
  const ch = text[offset] ?? "";
  if (state.isHash && ch === "#") {
    return { step: 0, stop: true, commentTail: text.slice(offset + 1) };
  }
  if (state.isDash && text.startsWith("--", offset)) {
    return { step: 0, stop: true, commentTail: text.slice(offset + 2) };
  }
  if (!state.isHash && !state.isDash && text.startsWith("//", offset)) {
    return { step: 0, stop: true, commentTail: text.slice(offset + 2) };
  }
  if (!state.isHash && text.startsWith("/*", offset)) {
    state.delimiter.active = "*/";
    return { step: 2, emit: " " };
  }
  return undefined;
}

function quoteStartStep(text: string, offset: number, state: StripState): StepResult | undefined {
  const ch = text[offset] ?? "";
  if (state.isHash && (ch === '"' || ch === "'")) {
    const triple = ch.repeat(3);
    if (text.startsWith(triple, offset)) {
      state.delimiter.active = triple;
      return { step: 3, emit: '"' };
    }
  }
  if (ch === "'" && !state.isHash) {
    const lifetimeLen = matchRustLifetime(text, offset, state.isRust);
    if (lifetimeLen > 0) {
      return { step: lifetimeLen, emit: text.slice(offset, offset + lifetimeLen) };
    }
  }
  if (ch === '"' || ch === "'" || (ch === "`" && !state.isHash && !state.isDash)) {
    state.delimiter.active = ch;
    return { step: 1, emit: '"' };
  }
  return undefined;
}

function stripCommentStep(
  text: string,
  offset: number,
  state: StripState,
  code: string,
): StepResult {
  const active = state.delimiter.active;
  if (active !== undefined) {
    if (active !== "*/" && text[offset] === "\\") return { step: 2 };
    if (text.startsWith(active, offset)) {
      state.delimiter.active = undefined;
      return { step: active.length };
    }
    return { step: 1 };
  }
  const comment = commentStartStep(text, offset, state);
  if (comment !== undefined) return comment;
  if (!state.isHash && !state.isDash && text[offset] === "/" && regexPrefix.test(code)) {
    const length = regexLiteral.exec(text.slice(offset))?.[0].length ?? 0;
    if (length > 0) return { step: length, emit: '"' };
  }
  return quoteStartStep(text, offset, state) ?? { step: 1, emit: text[offset] ?? "" };
}

export function stripHeuristicCommentsWithSuppression(
  text: string,
  filePath: string,
  delimiter: { active: string | undefined },
): { code: string; allowed: boolean } {
  const state: StripState = {
    delimiter,
    isHash: hashCommentPath.test(filePath),
    isDash: dashCommentPath.test(filePath),
    isRust: filePath.toLowerCase().endsWith(".rs"),
  };
  let code = "";
  let allowed = false;
  let i = 0;
  while (i < text.length) {
    const result = stripCommentStep(text, i, state, code);
    if (result.stop === true) {
      allowed = result.commentTail !== undefined && debugSuppression.test(result.commentTail);
      break;
    }
    if (result.emit !== undefined) code += result.emit;
    i += result.step;
  }
  if (delimiter.active === '"' || delimiter.active === "'") {
    delimiter.active = undefined;
  }
  return { code, allowed };
}

function stripHeuristicComments(
  text: string,
  filePath: string,
  delimiter: { active: string | undefined },
): string {
  return stripHeuristicCommentsWithSuppression(text, filePath, delimiter).code;
}

function scanProductionHunk(
  lines: readonly ReviewLine[],
  filePath: string,
  layers: readonly { name: string; pattern: RegExp }[],
  matchedLayers: Set<string>,
): number {
  let prodLoc = 0;
  const delimiter: { active: string | undefined } = { active: undefined };
  for (const line of lines) {
    if (line.kind === "delete") {
      prodLoc++;
      continue;
    }
    // An isolated delimiter can close a string that began before the hunk.
    if (
      line.kind === "context" &&
      delimiter.active === undefined &&
      contextDelimiter.test(line.text.trim())
    ) {
      continue;
    }
    const code = stripHeuristicComments(line.text, filePath, delimiter);
    if (line.kind !== "add") continue;
    prodLoc++;
    for (const layer of layers) {
      if (layer.pattern.test(code)) matchedLayers.add(layer.name);
    }
  }
  return prodLoc;
}

export function collectHeuristicWarnings(
  input: HeuristicInput,
  isProduction: (path: string) => boolean,
): SieveFinding[] {
  const warnings: SieveFinding[] = [];
  if (
    input.sizeBudgetLoc !== undefined &&
    (!Number.isSafeInteger(input.sizeBudgetLoc) || input.sizeBudgetLoc < 0)
  ) {
    throw new RangeError("sizeBudgetLoc must be a non-negative safe integer");
  }
  const budget = input.sizeBudgetLoc ?? DEFAULT_SIZE_BUDGET_LOC;
  const parityPairs = input.parityPairs ?? [];
  const layers = buildLayerMatchers(input.concurrencyLayers);
  const matchedLayers = new Set<string>();
  const prodPaths: string[] = [];
  let prodLoc = 0;

  for (const file of input.files) {
    if (!isProduction(file.path) || isGeneratedOrLockfile(file.path, input.generatedGlobs)) {
      continue;
    }
    prodPaths.push(file.path.toLowerCase());
    for (const hunk of file.hunks ?? []) {
      prodLoc += scanProductionHunk(hunk.lines, file.path, layers, matchedLayers);
    }
  }

  if (budget > 0 && prodLoc > budget) {
    warnings.push(
      warning(
        "size-budget",
        `Production diff has ${prodLoc} added/deleted lines (budget: ${budget}).`,
      ),
    );
  }
  if (
    parityPairs.length > 0 &&
    !input.files.some(
      (file) =>
        !isGeneratedOrLockfile(file.path, input.generatedGlobs) && isVectorFixture(file.path),
    )
  ) {
    for (const [left, right] of parityPairs) {
      const hasLeft = prodPaths.some((p) => matchesSuffixSpec(p, left));
      const hasRight = prodPaths.some((p) => matchesSuffixSpec(p, right));
      if (hasLeft && hasRight) {
        warnings.push(
          warning(
            "dual-engine-smell",
            `Production diff touches both ${left} and ${right} without a shared vector fixture.`,
          ),
        );
        break;
      }
    }
  }
  if (matchedLayers.size >= 2) {
    warnings.push(
      warning(
        "multi-layer-concurrency-smell",
        `Added production lines combine concurrency/caching layers (${[...matchedLayers].join(", ")}).`,
      ),
    );
  }
  return warnings;
}
