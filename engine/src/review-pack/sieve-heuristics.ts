import { pythonRegex } from "../parity/regex.ts";
import type { ReviewFile, ReviewLine, SieveFinding } from "./sieve.ts";

const DEFAULT_SIZE_BUDGET_LOC = 800;
const docPath = pythonRegex("(?:^|/)(?:docs?|documentation)(?:/|$)|\\.(?:md|mdx|rst|adoc)$", "i");
const standardGenerated = pythonRegex(
  "(?:^|/)(?:go\\.sum|[^/]*-lock\\.[^/]+|[^/]+\\.lock|[^/]+\\.pb\\.[^/]+|[^/]+\\.generated\\.[^/]+|[^/]+\\.min\\.[^/]+|[^/]+\\.snap)$",
  "i",
);
const hashCommentPath = pythonRegex("\\.(?:pyi?|sh|bash|zsh|rb|ya?ml|toml|r|pl)$", "i");
const dashCommentPath = pythonRegex("\\.(?:sql|lua|l?hs|ada|vhdl?)$", "i");
const rustLifetime = pythonRegex("^'[A-Za-z_][A-Za-z0-9_]*");
const contextDelimiter = pythonRegex("^(`|\x22{3}|''')\\s*[;,)]*$");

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

function globToRegExp(glob: string): RegExp {
  let source = "^";
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i] ?? "";
    if (ch === "*" && glob[i + 1] === "*") {
      if (glob[i + 2] === "/") {
        source += "(?:.*/)?";
        i += 2;
      } else {
        source += ".*";
        i++;
      }
    } else if (ch === "*") {
      source += "[^/]*";
    } else if (ch === "?") {
      source += "[^/]";
    } else {
      source += escapeRegExp(ch);
    }
  }
  return pythonRegex(`${source}$`, "i");
}

function isGeneratedOrLockfile(path: string, generatedGlobs?: readonly string[]): boolean {
  if (standardGenerated.test(path)) return true;
  if (!generatedGlobs || generatedGlobs.length === 0) return false;
  return generatedGlobs.some((glob) => globToRegExp(glob).test(path));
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
  inBlockComment: { active: boolean };
  isHash: boolean;
  isDash: boolean;
  isRust: boolean;
  quote: string | undefined;
};

type StepResult = { step: number; stop?: boolean; emit?: string };

function commentStartStep(text: string, offset: number, state: StripState): StepResult | undefined {
  const ch = text[offset] ?? "";
  if (state.isHash && ch === "#") return { step: 0, stop: true };
  if (state.isDash && text.startsWith("--", offset)) return { step: 0, stop: true };
  if (state.isHash || state.isDash) return undefined;
  if (text.startsWith("//", offset)) return { step: 0, stop: true };
  if (text.startsWith("/*", offset)) {
    state.inBlockComment.active = true;
    return { step: 2 };
  }
  return undefined;
}

function quoteStartStep(text: string, offset: number, state: StripState): StepResult | undefined {
  const ch = text[offset] ?? "";
  if (ch === "'" && !state.isHash) {
    const lifetimeLen = matchRustLifetime(text, offset, state.isRust);
    if (lifetimeLen > 0) {
      return { step: lifetimeLen, emit: text.slice(offset, offset + lifetimeLen) };
    }
  }
  if (ch === '"' || ch === "'" || (ch === "`" && !state.isHash && !state.isDash)) {
    state.quote = ch;
    return { step: 1, emit: '"' };
  }
  return undefined;
}

function stripCommentStep(text: string, offset: number, state: StripState): StepResult {
  if (state.inBlockComment.active) {
    const ends = text.startsWith("*/", offset);
    if (ends) state.inBlockComment.active = false;
    return { step: ends ? 2 : 1 };
  }
  const ch = text[offset] ?? "";
  if (state.quote !== undefined) {
    if (ch === "\\") return { step: 2 };
    if (ch === state.quote) state.quote = undefined;
    return { step: 1 };
  }
  return (
    commentStartStep(text, offset, state) ??
    quoteStartStep(text, offset, state) ?? { step: 1, emit: ch }
  );
}

function stripHeuristicComments(
  text: string,
  filePath: string,
  inBlockComment: { active: boolean },
): string {
  const state: StripState = {
    inBlockComment,
    isHash: hashCommentPath.test(filePath),
    isDash: dashCommentPath.test(filePath),
    isRust: filePath.toLowerCase().endsWith(".rs"),
    quote: undefined,
  };
  let code = "";
  let i = 0;
  while (i < text.length) {
    const result = stripCommentStep(text, i, state);
    if (result.stop === true) break;
    if (result.emit !== undefined) code += result.emit;
    i += result.step;
  }
  return code;
}

function scanProductionHunk(
  lines: readonly ReviewLine[],
  filePath: string,
  layers: readonly { name: string; pattern: RegExp }[],
  matchedLayers: Set<string>,
): number {
  let prodLoc = 0;
  const inBlockComment = { active: false };
  for (const line of lines) {
    if (line.kind === "delete") {
      prodLoc++;
      continue;
    }
    if (
      line.kind === "context" &&
      !inBlockComment.active &&
      contextDelimiter.test(line.text.trim())
    ) {
      continue;
    }
    const code = stripHeuristicComments(line.text, filePath, inBlockComment);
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

  if (prodLoc > budget) {
    warnings.push(
      warning(
        "size-budget",
        `Production diff has ${prodLoc} added/deleted lines (budget: ${budget}).`,
      ),
    );
  }
  if (parityPairs.length > 0 && !input.files.some((file) => isVectorFixture(file.path))) {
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
