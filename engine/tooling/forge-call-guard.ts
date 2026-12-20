import { globSync, readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Approved direct forge callers outside `src/singleflight/forge-client.ts`.
 * Paths are POSIX-normalized relative to `engine/`.
 */
export const APPROVED_FORGE_CALLERS: Readonly<Record<string, string>> = {
  "src/singleflight/forge-client.ts": "Shared ForgeClient gateway.",
  "src/receipt-head.ts":
    "Legacy gh pr view head verification pending ForgeClient migration (#610).",
};

export type ForgeCallViolation = {
  file: string;
  line: number;
  kind: "direct-github-api-url" | "direct-gh-subprocess";
  snippet: string;
};

const API_GITHUB_URL_PATTERN = /https?:\/\/api\.github\.com\b|\bapi\.github\.com\b/u;
const GH_SUBPROCESS_PATTERN =
  /\b(?:spawn|spawnSync|execFile|execFileSync|exec|execSync|observe)\s*\(\s*["'`]gh(?:\s+[^"'`]*)?["'`]/u;

function stripComments(source: string): string {
  // Preserve newlines inside block comments so reported line numbers stay accurate.
  return source.replaceAll(
    /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\/\/[^\n]*|\/\*[\s\S]*?\*\//gu,
    (match) => {
      if (match.startsWith("//")) return "";
      if (match.startsWith("/*")) return match.replaceAll(/[^\n]/gu, "");
      return match;
    },
  );
}

function lineNumberAt(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index; i++) {
    if (text[i] === "\n") line++;
  }
  return line;
}

function normalizePath(path: string): string {
  return path.replaceAll("\\", "/");
}

export function scanSourceForDirectForgeCalls(
  file: string,
  source: string,
  allowlist: Readonly<Record<string, string>> = APPROVED_FORGE_CALLERS,
): ForgeCallViolation[] {
  const normalized = normalizePath(file);
  if (/\.test\.[cm]?[jt]s$/u.test(normalized)) return [];
  if (Object.hasOwn(allowlist, normalized)) return [];
  const code = stripComments(source);
  const violations: ForgeCallViolation[] = [];
  const lines = code.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const lineText = lines[i] ?? "";
    if (API_GITHUB_URL_PATTERN.test(lineText)) {
      violations.push({
        file: normalized,
        line: i + 1,
        kind: "direct-github-api-url",
        snippet: lineText.trim().slice(0, 120),
      });
    }
  }
  const ghGlobal = new RegExp(GH_SUBPROCESS_PATTERN.source, "gu");
  for (const match of code.matchAll(ghGlobal)) {
    const index = match.index;
    const line = lineNumberAt(code, index);
    violations.push({
      file: normalized,
      line,
      kind: "direct-gh-subprocess",
      snippet: match[0].replaceAll(/\s+/gu, " ").trim().slice(0, 120),
    });
  }
  return violations;
}

export function scanEngineForDirectForgeCalls(
  engineRoot: string,
  allowlist: Readonly<Record<string, string>> = APPROVED_FORGE_CALLERS,
): ForgeCallViolation[] {
  const files = globSync("src/**/*.{ts,mts,cts,tsx,mjs}", {
    cwd: engineRoot,
    exclude: ["**/node_modules/**", "**/*.test.*"],
  });
  const violations: ForgeCallViolation[] = [];
  for (const file of files.sort()) {
    const source = readFileSync(join(engineRoot, file), "utf8");
    violations.push(...scanSourceForDirectForgeCalls(file, source, allowlist));
  }
  return violations;
}

if (import.meta.main) {
  const root = join(import.meta.dirname, "..");
  const violations = scanEngineForDirectForgeCalls(root);
  if (violations.length > 0) {
    for (const violation of violations) {
      console.error(
        `forge-call-guard: ${violation.file}:${violation.line} ${violation.kind}: ${violation.snippet}`,
      );
    }
    console.error(
      "Route forge calls through src/singleflight/forge-client.ts or register an approved caller in tooling/forge-call-guard.ts.",
    );
    process.exitCode = 1;
  }
}
