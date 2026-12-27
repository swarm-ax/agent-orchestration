// Python shlex.split in POSIX mode with comments disabled. Treat every word as text.
const SHELL_SPACE = " \t\r\n";

export function shellWords(text: string): string[] | string {
  const words: string[] = [];
  let word = "";
  let quote = "";
  let started = false;
  for (let at = 0; at < text.length; at += 1) {
    const c = text[at] ?? "";
    if (quote === "" && SHELL_SPACE.includes(c)) {
      if (started) words.push(word);
      word = "";
      started = false;
      continue;
    }
    started = true;
    if (c === quote) quote = "";
    else if (quote === "" && (c === "'" || c === '"')) quote = c;
    else if (c === "\\" && quote !== "'") {
      const next = text[++at];
      if (next === undefined) return "No escaped character";
      // shlex preserves backslashes inside double quotes except before a quote or backslash.
      word += quote === '"' && next !== '"' && next !== "\\" ? "\\" + next : next;
    } else word += c;
  }
  if (quote !== "") return "No closing quotation";
  if (started) words.push(word);
  return words;
}
