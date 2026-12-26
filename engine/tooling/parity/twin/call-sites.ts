const SUFFIX = /(?:orch\.py|orch-launcher\.sh|\/orch)(?=$|[\s"'\x60;|&<>()])/gu;
const ASSIGNMENT = /^([a-zA-Z_]\w*)=/u;
const ASSIGNMENT_TEXT =
  /(?<=[\s"'\x60;|&<>()]|^)[a-zA-Z_]\w*=(?:\$\((?:[^()]|\([^()]*\))*\)|\x60[^\x60]*\x60|"[^"]*"|'[^']*'|[^\s"'\x60;|&<>()])+/gu;
const VARIABLE = /\$(?:\{[#!]?[a-zA-Z_]\w*(?:\})?|[a-zA-Z_]\w*)/gu;
const TOKEN =
  /(?<comment>#[^\n]*)|(?<operator>[;|&<>()\n])|(?<word>(?:'[^']*'|"(?:\\[\s\S]|[^"\\])*"|\\[\s\S]|[^\s"'\x60;|&<>()\\])+)|[^ \t\r]/gu;
const HEREDOC =
  /(?<!<)<<(-?)[ \t]*((?:'[^']*'|"(?:\\[\s\S]|[^"\\])*"|\\[\s\S]|[^\s"'\x60;|&<>()\\])+)/uy;

type Exclusion = "assignment" | "comment" | "heredoc" | "inspection" | "quoted" | "probe";
export type Site = { at: number; end: number; alias?: true };

export type Context =
  | { excluded: Exclusion }
  | { candidate: false; variable?: boolean }
  | { candidate: true; stdinUnknown: boolean };

export function sites(command: string): Site[] {
  const aliases = new Set<string>();
  for (const [assignment] of command.matchAll(ASSIGNMENT_TEXT)) {
    const name = ASSIGNMENT.exec(assignment)?.[1];
    if (name !== undefined && [...assignment.matchAll(SUFFIX)].length > 0) aliases.add(name);
  }
  const found: Site[] = [...command.matchAll(SUFFIX)].map(({ index, 0: suffix }) => ({
    at: index,
    end: index + suffix.length,
  }));
  for (const { index, 0: variable } of command.matchAll(VARIABLE)) {
    if (aliases.has(variable.replaceAll(/[${}#!]/gu, "")))
      found.push({ at: index, end: index + variable.length, alias: true });
  }
  return found.sort((a, b) => a.at - b.at);
}

type Token = RegExpMatchArray & { index: number };

function heredocRows(command: string): { text: string; bodies: Set<number> } {
  const scanner = new RegExp(TOKEN.source, "gu");
  const open: { delimiter: string; tabs: boolean }[] = [];
  const bodies = new Set<number>();
  const parts: string[] = [];
  let from = 0;
  for (let token = scanner.exec(command); token !== null; token = scanner.exec(command)) {
    if (token[0] === "<") {
      HEREDOC.lastIndex = token.index;
      const header = HEREDOC.exec(command);
      const word = header?.[2];
      if (word !== undefined) {
        const delimiter = word.replaceAll(
          /'([^']*)'|"([^"]*)"|\\([\s\S])/gu,
          (_, single: string | undefined, double: string | undefined, escaped: string) =>
            single ?? double ?? escaped,
        );
        open.push({ delimiter, tabs: header?.[1] === "-" });
        scanner.lastIndex = HEREDOC.lastIndex;
      }
    } else if (token[0] === "\n" && open.length > 0) {
      let at = scanner.lastIndex;
      parts.push(command.slice(from, at));
      for (const { delimiter, tabs } of open) {
        while (at < command.length) {
          const newline = command.indexOf("\n", at);
          const end = newline < 0 ? command.length : newline;
          const row = command.slice(at, end);
          bodies.add(at);
          parts.push(" ".repeat(row.length), newline < 0 ? "" : "\n");
          at = newline < 0 ? end : end + 1;
          if ((tabs ? row.replace(/^\t+/u, "") : row) === delimiter) break;
        }
      }
      open.length = 0;
      from = scanner.lastIndex = at;
    }
  }
  parts.push(command.slice(from));
  return { text: parts.join(""), bodies };
}

const TEXT_HEAD = /^(?:echo|printf|git[ \t]+commit|gh[ \t]+(?:pr|issue))(?:\s|$)/u;
const TO_SHELL = /\|\s*(?:ba|da|k|z)?sh\b/u;
const INSPECT = /^(?:grep|rg|cat|ls|sed|head|tail)(?:\s|$)/u;
const SEPARATORS = new Set([";", "|", "&", "\n"]);
const UNCERTAIN_CWD = new Set(["cd", "pushd", "popd", "(", ")", "`"]);
const DIRECT = /^["']?(?:[^\s"'\x60;|&<>()$\\*?[]*\/)?scripts\/orch(?:\.py)?["']?$/u;

/** A double-quoted string still runs its substitutions. */
const runs = (quoted: string): boolean => quoted.startsWith('"') && /\$\(|\x60/u.test(quoted);

function classify(
  token: Token,
  at: number,
  prefix: string,
  piped: boolean,
  cwdUnknown: boolean,
  toShell: boolean,
): Context {
  if (token.groups?.["comment"] !== undefined) return { excluded: "comment" };
  if (ASSIGNMENT.test(token[0])) return { excluded: "assignment" };
  const before = prefix.trimStart();
  if (INSPECT.test(before)) return { excluded: "inspection" };
  const executable = before === "" || /^python3[ \t]+$/u.test(before);
  const template = token[0];
  if (TEXT_HEAD.test(before) && !toShell) {
    for (const quote of template.matchAll(/'[^']*'|"(?:\\[\s\S]|[^"\\])*"/gu))
      if (quote.index < at && at < quote.index + quote[0].length && !runs(quote[0]))
        return { excluded: "quoted" };
  }
  if (!executable || cwdUnknown || !DIRECT.test(token[0]))
    return { candidate: false, variable: /[$\x60]/u.test(token[0]) };
  return { candidate: true, stdinUnknown: piped };
}

/** Interpret shell context only far enough to exclude text or recognize existing call shapes. */
export function contexts(command: string, mentions: readonly Site[]): Context[] {
  const { text, bodies } = heredocRows(command);
  const tokens = text.matchAll(TOKEN);
  let token = tokens.next().value;
  let start = 0;
  let piped = false;
  let cwdUnknown = false;
  const found: Context[] = [];
  for (const site of mentions) {
    while (token !== undefined && token.index + token[0].length <= site.at) {
      const operator = token[0];
      // A previous cd or shell substitution can invalidate the recorded folder.
      if (UNCERTAIN_CWD.has(operator)) cwdUnknown = true;
      if (
        SEPARATORS.has(operator) &&
        !(operator === "&" && /[<>]/u.test(text[token.index - 1] ?? ""))
      ) {
        const previous = text[token.index - 1];
        const continued =
          operator === "\n" && /^\s*(?:#[^\n]*)?$/u.test(text.slice(start, token.index));
        start = token.index + 1;
        const pipeWithStderr = operator === "&" && previous === "|";
        if (!continued && !pipeWithStderr)
          piped = operator === "|" && previous !== "|" && text[start] !== "|";
      }
      token = tokens.next().value;
    }
    const row = command.lastIndexOf("\n", site.at - 1) + 1;
    if (bodies.has(row)) found.push({ excluded: "heredoc" });
    else if (token === undefined || token.index > site.at) found.push({ candidate: false });
    else
      found.push(
        classify(
          token,
          site.at - token.index,
          text.slice(start, token.index),
          piped,
          cwdUnknown,
          TO_SHELL.test(text),
        ),
      );
  }
  return found;
}

/** The replay cannot copy an input redirection. Quotes and escaped operators are words. */
export function redirectsInput(tail: string): boolean {
  for (const token of tail.matchAll(TOKEN)) {
    const operator = token.groups?.["operator"];
    if (operator === "<") return true;
    if (operator === "&" && tail[token.index - 1] === ">") continue;
    if (operator !== undefined && operator !== ">") break;
  }
  return false;
}
