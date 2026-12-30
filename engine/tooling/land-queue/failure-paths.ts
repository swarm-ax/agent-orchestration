import { commandHints } from "./command-hints.ts";

/** Paths are hints only; they never constitute proof that a pull is faulty. */
export type FailureAnnotation = { path: string; annotation_level: string; message?: string };
export type FailurePaths = {
  primary: string[];
  secondary: string[];
  ambiguous: boolean;
  commandHints?: string[][];
};

const MAX_TAIL = 256 * 1024;
const MAX_LINE = 8192;

// Removing terminal escape sequences must not join two otherwise unrelated path fragments.
function clean(text: string): string {
  return (
    text
      // oxlint-disable-next-line no-control-regex -- Terminal control sequences must be removed
      .replaceAll(/\x1b\[[0-?]*[ -/]*[@-~]/gu, "")
      // oxlint-disable-next-line no-control-regex -- Terminal control sequences must be removed
      .replaceAll(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\|$)/gu, " ")
      // oxlint-disable-next-line no-control-regex -- Terminal control sequences must be removed
      .replaceAll(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/gu, " ")
  );
}

function resolvePath(raw: string, repoPaths: ReadonlySet<string>): string | null | undefined {
  let path = clean(raw)
    .trim()
    .replace(/^file:\/\//u, "")
    .replaceAll("\\", "/");
  path = path.replace(/^(?:\.\/)+/u, "");
  const parts = path.split("/");
  if (
    parts.includes("..") ||
    parts.includes("node_modules") ||
    (parts.includes("") && !path.startsWith("/"))
  )
    return undefined;
  if (repoPaths.has(path)) return path;
  let found: string | undefined;
  for (const candidate of repoPaths) {
    if (
      candidate.endsWith(`/${path}`) ||
      (path.startsWith("/") && path.endsWith(`/${candidate}`))
    ) {
      if (found !== undefined && found !== candidate) return null;
      found = candidate;
    }
  }
  return found;
}

function boundedLines(text: string): string[] {
  return clean(text.slice(-MAX_TAIL))
    .split("\n")
    .filter((line) => line.length <= MAX_LINE);
}

// Tokenize bounded lines first; each expression operates on one short token.
function candidates(text: string): string[] {
  const result: string[] = [];
  for (const line of boundedLines(text)) {
    for (const token of line.split(/[\s"'<>\u005b\u005d{},]+/u)) {
      const start = token.startsWith("file://") ? 7 : /^[A-Za-z]:[\\/]/u.test(token) ? 2 : 0;
      const separator = token.slice(start).search(/[:(]/u);
      if (separator < 0) continue;
      const index = start + separator;
      if (/^(?::\d+(?::\d+)?(?::[^:]*)?|\(\d+(?:,\d+)?\):?)$/u.test(token.slice(index)))
        result.push(token.slice(0, index));
    }
    const traceback = /\bFile "([^"\r\n]+)", line \d+/u.exec(line);
    if (traceback?.[1] !== undefined) result.push(traceback[1]);
    const failure = /(?:^|\s)(?:FAIL|test file failed:)\s+([^\s]+)/u.exec(line);
    if (failure?.[1] !== undefined) result.push(failure[1]);
  }
  return result;
}

export function extractFailurePaths(
  annotations: readonly FailureAnnotation[],
  repoPaths: ReadonlySet<string>,
  logTail = "",
): FailurePaths {
  const primary: string[] = [];
  const secondary: string[] = [];
  const seen = new Set<string>();
  const state = { ambiguous: false };
  function add(raw: string, destination: string[]): void {
    const path = resolvePath(raw, repoPaths);
    if (path === null) state.ambiguous = true;
    else if (path !== undefined && !seen.has(path)) {
      seen.add(path);
      destination.push(path);
    }
  }
  for (const annotation of annotations) {
    if (annotation.annotation_level === "failure" && annotation.path !== ".github")
      add(annotation.path, primary);
  }
  for (const annotation of annotations) {
    if (annotation.annotation_level === "failure") {
      for (const path of candidates(annotation.message ?? "")) add(path, secondary);
    }
  }
  // Exact files named only by the log must be seen before any directory or command match.
  if (!state.ambiguous) {
    const destination = seen.size === 0 ? primary : secondary;
    for (const path of candidates(logTail)) add(path, destination);
  }
  const messages = annotations
    .filter((annotation) => annotation.annotation_level === "failure")
    .map((annotation) => annotation.message ?? "");
  const hints = commandHints([...messages, logTail].flatMap(boundedLines), repoPaths);
  return {
    primary,
    secondary,
    ambiguous: state.ambiguous,
    ...(hints.length > 0 && { commandHints: hints }),
  };
}
