/** Subcommand names in failure lines, resolved to the files that implement them. */
const FAILURE = /✖|\bnot ok\b|\bFAIL:|Error\b|\berror:/u;

function commandTokens(lines: readonly string[]): Set<string> {
  const tokens = new Set<string>();
  for (const line of lines) {
    // Passing test names mention commands too.
    if (line.includes("✔") || !FAILURE.test(line)) continue;
    for (const match of line.matchAll(/\borch\.py[ \t]+([a-z][a-z0-9-]*)/gu))
      tokens.add(match[1] ?? "");
    if (!/✖|\bnot ok\b|\bFAIL:/u.test(line)) continue;
    for (const match of line.matchAll(/(?<![\w./-])([a-z][a-z0-9-]*):(?=\s)/gu))
      tokens.add(match[1] ?? "");
  }
  return tokens;
}

// "escalate-cap" belongs to both "escalate" and "escalate-cap".
function prefixes(stem: string, separator: string): string[] {
  const parts = stem.split(separator);
  return parts.map((_, index) => parts.slice(0, index + 1).join("-"));
}

// Only command modules count: a file inside another command is not a command of its own.
function commandsOf(path: string): string[] {
  const directory = /^engine\/src\/(?:commands\/|commands-)([^/]+)\//u.exec(path)?.[1];
  const module = /^engine\/src\/commands-[^/]+\/([^/.]+)[^/]*\.ts$/u.exec(path)?.[1];
  const script = /^skills\/agent-orchestration\/scripts\/orch_([^/.]+)\.py$/u.exec(path)?.[1];
  return [
    ...(directory === undefined ? [] : [directory]),
    ...(module === undefined ? [] : prefixes(module, "-")),
    ...(script === undefined ? [] : prefixes(script, "_")),
  ];
}

// One pass over the repository, so resolving any number of tokens costs a lookup each.
function commandIndex(repoPaths: ReadonlySet<string>): Map<string, string[]> {
  const index = new Map<string, string[]>();
  for (const path of repoPaths) {
    for (const command of new Set(commandsOf(path))) {
      const files = index.get(command);
      if (files) files.push(path);
      else index.set(command, [path]);
    }
  }
  return index;
}

/**
 * One file group per command that exists in the repository. Deferred, so the repository is
 * indexed only when no file or directory matched; undefined when no line names a command.
 */
export function commandHints(
  lines: readonly string[],
  repoPaths: ReadonlySet<string>,
): (() => string[][]) | undefined {
  const tokens = commandTokens(lines);
  if (tokens.size === 0) return undefined;
  return () => {
    const index = commandIndex(repoPaths);
    return [...tokens].flatMap((token) => {
      const files = index.get(token);
      return files ? [files] : [];
    });
  };
}

export function siblingTestCommands(left: Set<string>, right: Set<string>): string[] {
  const commands = (paths: Set<string>, other: Set<string>) =>
    new Set(
      [...paths]
        .filter((path) => !other.has(path))
        .flatMap((path) => commandsOf(path).filter((command) => command !== "routing")),
    );
  const tests = (paths: Set<string>) =>
    new Set([...paths].filter((path) => /\.test\.[cm]?[jt]s$/u.test(path)));
  const paired = (a: Set<string>, b: Set<string>) =>
    commands(tests(a), b).intersection(commands(b, a));
  return [...paired(left, right).union(paired(right, left))].sort();
}
