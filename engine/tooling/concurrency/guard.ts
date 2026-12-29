import { globSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const TEST_FILE_RE = /\.(?:process\.|perf\.)?test\.ts$/u;
const READ_STABLE_RE = /(?<![$\w])readStable\s*\(/gu;
const STAT_CALL_RE = /(?<![$\w])(?:lstatSync|statSync)\s*\(/gu;
const JOIN_CALL_RE = /(?<![$\w])(?:join|resolve)\s*\(/gu;
const GIT_CONFIG_LITERAL_RE = /\.git[\\/]config\b|config\.worktree\b/u;
const GIT_CONFIG_TEMPLATE_RE =
  /\$\{\s*(?:[\w$]+\.)?(?:gitDir|commonDir|gitCommonDir|git|common)\s*\}[\\/]config(?:\.worktree)?(?:["'`]|$)/u;
const GIT_DIR_IDENT_RE = /^(?:[\w$]+\.)?(?:gitDir|commonDir|gitCommonDir|git|common)$/u;
const REGEX_PREFIX_KEYWORDS = new Set([
  "return",
  "throw",
  "case",
  "in",
  "of",
  "instanceof",
  "typeof",
  "void",
  "delete",
  "yield",
  "await",
  "new",
  "else",
  "do",
]);
const REGEX_PREFIX_PUNCT = "=([{,;:?!&|^~+-%<>";

type MaskedSource = {
  codeOnly: string[];
  commentFree: string[];
};

function blankRange(chars: string[], source: string, start: number, end: number): void {
  for (let i = start; i < end; i++) {
    if (source.charCodeAt(i) !== 10) chars[i] = " ";
  }
}

function skipComment(masked: MaskedSource, source: string, i: number): number {
  const lineComment = source[i + 1] === "/";
  const marker = lineComment ? "\n" : "*/";
  const found = source.indexOf(marker, i + 2);
  const end = found < 0 ? source.length : lineComment ? found : found + 2;
  blankRange(masked.codeOnly, source, i, end);
  blankRange(masked.commentFree, source, i, end);
  return end;
}

function skipQuoted(masked: MaskedSource, source: string, start: number): number {
  const quote = source[start];
  let i = start + 1;
  while (i < source.length) {
    const ch = source[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    i++;
    if (ch === quote) break;
  }
  blankRange(masked.codeOnly, source, start + 1, Math.max(start + 1, i - 1));
  return i;
}

function scanTemplate(
  masked: MaskedSource,
  source: string,
  start: number,
  scanBlock: (idx: number, inTemplate: boolean) => number,
): number {
  let i = start + 1;
  while (i < source.length) {
    const ch = source[i];
    if (ch === "\\") {
      blankRange(masked.codeOnly, source, i, Math.min(i + 2, source.length));
      i += 2;
      continue;
    }
    if (ch === "`") return i + 1;
    if (ch === "$" && source[i + 1] === "{") {
      i = scanBlock(i + 2, true);
      continue;
    }
    if (source.charCodeAt(i) !== 10) masked.codeOnly[i] = " ";
    i++;
  }
  return i;
}

const QUOTED_LITERAL_RE = /^(['"`])([^'"`\\]*)\1$/u;

function skipRegex(masked: MaskedSource, source: string, start: number): number {
  let i = start + 1;
  let inClass = false;
  while (i < source.length) {
    const ch = source[i];
    if (ch === "\\") {
      i = Math.min(i + 2, source.length);
      continue;
    }
    if (ch === "[") inClass = true;
    else if (ch === "]") inClass = false;
    else if (ch === "/" && !inClass) {
      i++;
      break;
    } else if (ch === "\n") break;
    i++;
  }
  while (/[a-zA-Z]/u.test(source[i] ?? "")) i++;
  blankRange(masked.codeOnly, source, start, i);
  return i;
}

function readWordEnd(source: string, start: number): number {
  let i = start + 1;
  while (/[$\w]/u.test(source[i] ?? "")) i++;
  return i;
}

type LexState = {
  i: number;
  braces: number;
  regexAllowed: boolean;
  inTemplate: boolean;
};

function skipLiteralOrComment(
  state: LexState,
  ch: string,
  next: string,
  masked: MaskedSource,
  source: string,
  scanBlock: (idx: number, inTemplate: boolean) => number,
): boolean {
  if (ch === "/" && (next === "/" || next === "*")) {
    state.i = skipComment(masked, source, state.i);
    return true;
  }
  if (ch === '"' || ch === "'") {
    state.i = skipQuoted(masked, source, state.i);
    state.regexAllowed = false;
    return true;
  }
  if (ch === "`") {
    state.i = scanTemplate(masked, source, state.i, scanBlock);
    state.regexAllowed = false;
    return true;
  }
  if (ch === "/" && state.regexAllowed) {
    state.i = skipRegex(masked, source, state.i);
    state.regexAllowed = false;
    return true;
  }
  return false;
}

function stepToken(
  state: LexState,
  masked: MaskedSource,
  source: string,
  scanBlock: (idx: number, inTemplate: boolean) => number,
): boolean {
  const ch = source[state.i] ?? "";
  const next = source[state.i + 1] ?? "";
  if (/\s/u.test(ch)) {
    state.i++;
  } else if (skipLiteralOrComment(state, ch, next, masked, source, scanBlock)) {
    return false;
  } else if (/[$\w]/u.test(ch)) {
    const end = readWordEnd(source, state.i);
    state.regexAllowed = REGEX_PREFIX_KEYWORDS.has(source.slice(state.i, end));
    state.i = end;
  } else if ((ch === "+" && next === "+") || (ch === "-" && next === "-")) {
    state.i += 2;
    state.regexAllowed = false;
  } else if (state.inTemplate && ch === "{") {
    state.braces++;
    state.regexAllowed = true;
    state.i++;
  } else if (state.inTemplate && ch === "}") {
    state.i++;
    if (state.braces === 0) return true;
    state.braces--;
    state.regexAllowed = false;
  } else {
    state.regexAllowed = REGEX_PREFIX_PUNCT.includes(ch);
    state.i++;
  }
  return false;
}

function maskSource(source: string): { codeOnly: string; commentFree: string } {
  const masked: MaskedSource = {
    codeOnly: source.split(""),
    commentFree: source.split(""),
  };
  const scanBlock = (start: number, inTemplate: boolean): number => {
    const state: LexState = { i: start, braces: 0, regexAllowed: true, inTemplate };
    while (state.i < source.length) {
      if (stepToken(state, masked, source, scanBlock)) return state.i;
    }
    return state.i;
  };
  scanBlock(0, false);
  return {
    codeOnly: masked.codeOnly.join(""),
    commentFree: masked.commentFree.join(""),
  };
}

function lineNumber(source: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset; i++) {
    if (source.charCodeAt(i) === 10) line++;
  }
  return line;
}

function splitTopLevelArgs(codeOnly: string, openParen: number): [number, number][] {
  const args: [number, number][] = [];
  let start = openParen + 1;
  let depth = 0;
  for (let i = openParen + 1; i < codeOnly.length; i++) {
    const ch = codeOnly[i];
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") {
      if (ch === ")" && depth === 0) {
        if (codeOnly.slice(start, i).trim().length > 0) args.push([start, i]);
        return args;
      }
      if (depth > 0) depth--;
    } else if (ch === "," && depth === 0) {
      args.push([start, i]);
      start = i + 1;
    }
  }
  return args;
}

function unquote(expr: string): string | undefined {
  const match = QUOTED_LITERAL_RE.exec(expr.trim());
  return match?.[2];
}

function isGitConfigJoin(rawArgs: readonly string[]): boolean {
  if (rawArgs.length < 2) return false;
  const lastRaw = rawArgs.at(-1) ?? "";
  const lastLiteral = unquote(lastRaw);
  if (lastLiteral !== "config" && lastLiteral !== "config.worktree") return false;
  const earlier = rawArgs.slice(0, -1);
  return earlier.some((arg) => {
    const trimmed = arg.trim();
    return unquote(trimmed) === ".git" || GIT_DIR_IDENT_RE.test(trimmed);
  });
}

function isGitConfigArg(commentFree: string, codeOnly: string, openParen: number): boolean {
  const first = splitTopLevelArgs(codeOnly, openParen)[0];
  if (first === undefined) return false;
  const [argStart, argEnd] = first;
  const rawArg = commentFree.slice(argStart, argEnd);
  if (GIT_CONFIG_LITERAL_RE.test(rawArg) || GIT_CONFIG_TEMPLATE_RE.test(rawArg)) return true;
  const codeArg = codeOnly.slice(argStart, argEnd);
  JOIN_CALL_RE.lastIndex = 0;
  for (let match = JOIN_CALL_RE.exec(codeArg); match !== null; match = JOIN_CALL_RE.exec(codeArg)) {
    const joinOpen = argStart + match.index + match[0].length - 1;
    const rawArgs = splitTopLevelArgs(codeOnly, joinOpen).map(([s, e]) => commentFree.slice(s, e));
    if (isGitConfigJoin(rawArgs)) return true;
  }
  return false;
}

export function checkConcurrencySource(relPath: string, source: string): string[] {
  const normalized = relPath.replaceAll("\\", "/");
  if (
    !normalized.startsWith("src/") ||
    !normalized.endsWith(".ts") ||
    TEST_FILE_RE.test(normalized)
  )
    return [];
  const checkReadStable =
    !normalized.startsWith("src/plan-catalog/") && source.includes("readStable");
  const checkGitConfigStat =
    normalized !== "src/commands/review/git-config-watch.ts" && source.includes("statSync");
  if (!checkReadStable && !checkGitConfigStat) return [];

  const { codeOnly, commentFree } = maskSource(source);
  const findings: { offset: number; message: string }[] = [];

  if (checkReadStable) {
    READ_STABLE_RE.lastIndex = 0;
    for (
      let match = READ_STABLE_RE.exec(codeOnly);
      match !== null;
      match = READ_STABLE_RE.exec(codeOnly)
    ) {
      findings.push({
        offset: match.index,
        message: `engine/${normalized}:${lineNumber(source, match.index)}: direct readStable() outside plan-catalog/ is forbidden; use readStableRetry() from plan-catalog/files.ts instead.`,
      });
    }
  }

  if (checkGitConfigStat) {
    STAT_CALL_RE.lastIndex = 0;
    for (
      let match = STAT_CALL_RE.exec(codeOnly);
      match !== null;
      match = STAT_CALL_RE.exec(codeOnly)
    ) {
      const openParen = match.index + match[0].length - 1;
      if (isGitConfigArg(commentFree, codeOnly, openParen)) {
        findings.push({
          offset: match.index,
          message: `engine/${normalized}:${lineNumber(source, match.index)}: direct statSync/lstatSync on Git config outside git-config-watch.ts is forbidden; use watchGitConfigSemantic / gitConfigSemantic from commands/review/git-config-watch.ts instead.`,
        });
      }
    }
  }

  return findings.sort((a, b) => a.offset - b.offset).map((entry) => entry.message);
}

export function checkConcurrencyGuards(engineRoot: string): string[] {
  const files = globSync("src/**/*.ts", {
    cwd: engineRoot,
    exclude: ["**/node_modules/**", "**/*.test.ts", "**/*.process.test.ts", "**/*.perf.test.ts"],
  }).sort();
  return files.flatMap((file) =>
    checkConcurrencySource(file, readFileSync(join(engineRoot, file), "utf8")),
  );
}

if (import.meta.main) {
  const errors = checkConcurrencyGuards(fileURLToPath(new URL("../..", import.meta.url)));
  for (const error of errors) console.error(error);
  if (errors.length > 0) process.exitCode = 1;
}
