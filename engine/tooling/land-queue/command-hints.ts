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

function implementsCommand(path: string, token: string): boolean {
  if (
    path.startsWith(`engine/src/commands/${token}/`) ||
    path.startsWith(`engine/src/commands-${token}/`)
  )
    return true;
  // Flat commands-* groups split one command into <token>-*.ts; other names must match exactly.
  const flat = /^engine\/src\/commands-[^/]+\/([^/.]+)[^/]*\.ts$/u.exec(path)?.[1];
  const nested = /^engine\/src\/commands\/[^/]+\/([^/.]+)[^/]*\.ts$/u.exec(path)?.[1];
  if (flat === token || flat?.startsWith(`${token}-`) === true || nested === token) return true;
  const script = /^skills\/agent-orchestration\/scripts\/orch_([^/.]+)\.py$/u.exec(path)?.[1];
  const snake = token.replaceAll("-", "_");
  return script === snake || script?.startsWith(`${snake}_`) === true;
}

/** One file group per command that exists in the repository. */
export function commandHints(lines: readonly string[], repoPaths: ReadonlySet<string>): string[][] {
  const files = [...repoPaths];
  return [...commandTokens(lines)]
    .map((token) => files.filter((path) => implementsCommand(path, token)))
    .filter((group) => group.length > 0);
}
