// This count deliberately ignores shell syntax. Keep it independent of the extractor.
export function countMentions(command: string): number {
  const cli = /(?:orch\.py|orch-launcher\.sh|\/orch)$/u;
  const aliases = new Set<string>();
  for (const [, name, value = ""] of command.matchAll(
    /(?:^|[\s"'\x60;|&<>()])([a-zA-Z_][\w]*)=((?:\$\((?:[^()]|\([^()]*\))*\)|\x60[^\x60]*\x60|"[^"]*"|'[^']*'|[^\s"'\x60;|&<>()])+)/gu,
  ))
    if (name !== undefined && value.split(/[\s"'\x60;|&<>()]+/u).some((word) => cli.test(word)))
      aliases.add(name);

  let total = command.split(/[\s"'\x60;|&<>()]+/u).filter((word) => cli.test(word)).length;
  for (const [, braced, bare] of command.matchAll(/\$\{[#!]?([a-zA-Z_]\w*)|\$([a-zA-Z_]\w*)/gu))
    if (aliases.has(braced ?? bare ?? "")) total++;
  return total;
}
