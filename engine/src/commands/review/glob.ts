// Repo-relative path globs, as _glob_re in orch_core.py: `*` and `?` stay inside one directory,
// `**` crosses them, a bare path or trailing `/` means that file or directory; case-sensitive.
// The Python source compiles with pythonRegex, so `.` keeps Python's meaning (not a newline).
import { pythonRegex } from "../../parity/regex.ts";

// re.escape quotes more characters; the rest match themselves unquoted.
const SPECIAL = new Set("()[]{}?*+|^$\\.");
const MAGIC = ["*", "?", "["];
export const hasGlobMagic = (glob: string): boolean => MAGIC.some((char) => glob.includes(char));
function escape(text: string): string {
  let source = "";
  for (const char of text) source += SPECIAL.has(char) ? `\\${char}` : char;
  return source;
}

function classSource(glob: string, index: number): { source: string; next: number } {
  const end = glob.indexOf("]", index + 1);
  if (end <= index + 1 || glob.slice(index + 1, end).includes("/"))
    return { source: "\\[", next: index + 1 };
  const inner = glob.slice(index + 1, end);
  return { source: `[${inner.startsWith("!") ? `^${inner.slice(1)}` : inner}]`, next: end + 1 };
}

function globSource(glob: string, subtree: boolean): string {
  let text = glob;
  if (text.endsWith("/")) text += "**";
  else if (subtree && !hasGlobMagic(text)) return `${escape(text)}(?:/.*)?\\Z`;
  const one = (char = "") => (char === "*" ? "[^/]*" : char === "?" ? "[^/]" : escape(char));
  let source = "";
  for (let index = 0; index < text.length;) {
    let part = { source: one(text[index]), next: index + 1 };
    if (text.startsWith("**/", index)) part = { source: "(?:.*/)?", next: index + 3 };
    else if (text.startsWith("**", index)) part = { source: ".*", next: index + 2 };
    else if (text[index] === "[") part = classSource(text, index);
    source += part.source;
    index = part.next;
  }
  return `${source}\\Z`;
}

/** Throws SyntaxError where Python raises re.error, such as for the class `[z-a]`. */
export function globRegExp(glob: string, subtree = true): RegExp {
  return pythonRegex(`\\A(?:${globSource(glob, subtree)})`);
}

export const anyMatch = (patterns: readonly RegExp[], text: string): boolean =>
  patterns.some((pattern) => pattern.test(text));

export function globMatch(glob: string, path: string, subtree = true): boolean {
  return globRegExp(glob, subtree).test(path);
}
