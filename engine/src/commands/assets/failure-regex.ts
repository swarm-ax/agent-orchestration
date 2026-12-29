import { pythonRegex } from "../../parity/regex.ts";

const FLAGS = pythonRegex(String.raw`^\(\?([imsux]+)\)`);
const REPEAT = pythonRegex(String.raw`^\{(?:[0-9]+|[0-9]*,[0-9]*)\}`);
const GROUP = pythonRegex(String.raw`^\(\?(?:[:=!]|<[=!]|P[<=]|-?i:)`);
const ASCII_LETTER = pythonRegex("[A-Za-z]");
const VERBOSE_SPACE = " \t\n\r\v\f";

export class InvalidFailureRegex extends Error {
  constructor(source: string, at: number, description: string) {
    const before = source.slice(0, at);
    const pos = Array.from(before).length;
    const newline = before.lastIndexOf("\n");
    const location = source.includes("\n")
      ? ` (line ${before.split("\n").length}, column ${Array.from(before.slice(newline + 1)).length + 1})`
      : "";
    super(`${description} at position ${pos}${location}`);
  }
}

function commentEnd(source: string, at: number): number {
  for (let i = at + 3; i < source.length; i += 1) {
    if (source[i] === ")") return i;
    if (source[i] === "\\") i += 1;
  }
  throw new InvalidFailureRegex(source, at, "missing ), unterminated comment");
}

const HEX = pythonRegex("^[0-9a-fA-F]+");
const HEX_WIDTH = new Map([
  ["x", 2],
  ["u", 4],
  ["U", 8],
]);

function readEscape(source: string, at: number, inClass: boolean, verbose: boolean) {
  const next = source[at + 1];
  if (next === undefined) throw new InvalidFailureRegex(source, at, "bad escape (end of pattern)");
  if (inClass && "BAZz".includes(next))
    throw new InvalidFailureRegex(source, at, `bad escape \\${next}`);
  if (ASCII_LETTER.test(next) && !"AbBdDsSwWZzafnrtvxuUN".includes(next))
    throw new InvalidFailureRegex(source, at, `bad escape \\${next}`);
  if (verbose && "0123456789".includes(next))
    throw new SyntaxError("Numeric escapes are unsupported in verbose patterns");
  if (next === "N") throw new SyntaxError("Named Unicode character escapes are unsupported");
  const width = HEX_WIDTH.get(next);
  if (width === undefined) return { text: "\\" + next, count: 2 };
  const digits = HEX.exec(source.slice(at + 2, at + 2 + width))?.[0] ?? "";
  const escape = "\\" + next + digits;
  if (digits.length !== width)
    throw new InvalidFailureRegex(source, at, "incomplete escape " + escape);
  if (width !== 8) return { text: escape, count: 2 + width };
  if (Number.parseInt(digits, 16) > 0x10ffff)
    throw new InvalidFailureRegex(source, at, "bad escape " + escape);
  return { text: `\\u{${digits}}`, count: 2 + width };
}

type PatternParts = { body: string; modes: string };

function groupStart(source: string, at: number, state: Scan): number {
  const rest = source.slice(at);
  const global = FLAGS.exec(rest);
  if (global !== null) {
    if (state.body !== "")
      throw new InvalidFailureRegex(source, at, "global flags not at the start of the expression");
    for (const flag of global[1] ?? "") state.modes.add(flag);
    return global[0].length;
  }
  const prefix = source[at + 1] === "?" ? GROUP.exec(rest)?.[0] : "(";
  if (prefix === undefined) throw new SyntaxError("Unsupported Python regex group");
  state.groups.push(at);
  state.body += prefix;
  return prefix.length;
}

type Scan = {
  modes: Set<string>;
  groups: number[];
  body: string;
  classAt: number;
  firstMember: number;
};

function appendToken(source: string, at: number, state: Scan): number {
  const ch = source[at] ?? "";
  if (ch === "\\") {
    const escape = readEscape(source, at, state.classAt >= 0, state.modes.has("x"));
    state.body += escape.text;
    return escape.count;
  }
  if (state.classAt >= 0) {
    if (ch === "]" && at !== state.firstMember) state.classAt = -1;
    state.body += ch;
    return 1;
  }
  if (ch === "[") {
    state.classAt = at;
    state.firstMember = at + (source[at + 1] === "^" ? 2 : 1);
  }
  if (ch === "(") return groupStart(source, at, state);
  if (ch === ")" && state.groups.pop() === undefined)
    throw new InvalidFailureRegex(source, at, "unbalanced parenthesis");
  if (ch === "{") {
    const repeat = REPEAT.exec(source.slice(at))?.[0];
    state.body += repeat === undefined ? "\\{" : repeat.replace("{,", "{0,").replace("{0,}", "*");
    return repeat?.length ?? 1;
  }
  state.body += ch === "}" || ch === "]" ? "\\" + ch : ch;
  return 1;
}

function triviaEnd(source: string, at: number, verbose: boolean): number {
  if (source.startsWith("(?#", at)) return commentEnd(source, at) + 1;
  if (!verbose) return at;
  const ch = source[at] ?? "";
  if (ch === "#") {
    for (let i = at + 1; i < source.length; i += 1) {
      if (source[i] === "\n") return i + 1;
      if (source[i] !== "\\") continue;
      if (i + 1 === source.length)
        throw new InvalidFailureRegex(source, i, "bad escape (end of pattern)");
      i += 1;
    }
    return source.length;
  }
  return VERBOSE_SPACE.includes(ch) ? at + 1 : at;
}

function normalize(source: string, flags: string): PatternParts {
  const state: Scan = { modes: new Set(flags), groups: [], body: "", classAt: -1, firstMember: -1 };
  let trivia = false;
  let at = 0;
  let previousAt = -1;
  while (at < source.length) {
    const next = state.classAt < 0 ? triviaEnd(source, at, state.modes.has("x")) : at;
    if (next !== at) {
      trivia = true;
      at = next;
      continue;
    }
    const ch = source[at] ?? "";
    if (trivia && ch === "?" && state.groups.at(-1) === previousAt && state.body.endsWith("("))
      throw new SyntaxError("Whitespace or comments in group prefixes are unsupported");
    if (trivia && "?+".includes(ch) && "*+?}".includes(state.body.at(-1) ?? " "))
      throw new SyntaxError("Whitespace or comments between repeat operators are unsupported");
    trivia = false;
    previousAt = at;
    at += appendToken(source, at, state);
  }
  if (state.classAt >= 0)
    throw new InvalidFailureRegex(source, state.classAt, "unterminated character set");
  const open = state.groups.at(-1);
  if (open !== undefined)
    throw new InvalidFailureRegex(source, open, "missing ), unterminated subpattern");
  state.modes.delete("x");
  return { body: state.body, modes: [...state.modes].join("") };
}

export function failureRegex(source: string, flags = "", full = false): RegExp {
  const { body, modes } = normalize(source, flags);
  const pattern = pythonRegex(body, modes);
  // Compile the unwrapped pattern first. The wrapper must never balance invalid input.
  return full ? pythonRegex(String.raw`\A(?:${body})\Z`, modes) : pattern;
}
