import { globSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { isAbsolute, join, resolve } from "node:path";

import { contexts, redirectsInput, sites, type Context } from "./call-sites.ts";
import { countMentions } from "./mention-count.ts";

export type Reason = "variable" | "pattern" | "unparsed";
export type Words = { readonly words: string[]; readonly skip?: Reason };

/** One distinct call (words and folder) and how many times it was made. */
export interface Found {
  readonly argv: readonly string[];
  readonly cwd: string;
  readonly count: number;
  readonly skip?: Reason;
}

const STOP = new Set([";", "|", "&", "<", ">", "(", ")", "\n"]);
const ESCAPED = new Set(["\\", '"', "$", "`", "\n"]);

type Node = { readonly type: string; readonly start: number; readonly end: number } & Record<
  string,
  unknown
>;
type Parse = (name: string, text: string) => { program: Node; errors: readonly unknown[] };
// The JavaScript parser the engine's tooling already has, through knip.
const knip = realpathSync(join(import.meta.dirname, "../../../node_modules/knip/package.json"));
const { parseSync } = createRequire(knip)("oxc-parser") as { parseSync: Parse };

/** The double-quoted piece that opens at `at`: its value and its closing quote. */
function doubleQuoted(text: string, open: number): { value: string; end: number } | Reason {
  let value = "";
  let at = open + 1;
  for (; text[at] !== '"'; at++) {
    const inner = text[at];
    if (inner === undefined) return "unparsed";
    if (inner === "$" || inner === "`") return "variable";
    const next = text[at + 1] ?? "";
    if (inner !== "\\" || !ESCAPED.has(next)) value += inner;
    else if (text[++at] !== "\n") value += next;
  }
  return { value, end: at };
}

/** The piece of a word at `at` (quoted, escaped or one plain character) and where it ends. */
function piece(text: string, at: number): { value: string; end: number } | Reason {
  const char = text[at] ?? "";
  if (char === "'") {
    const close = text.indexOf("'", at + 1);
    return close < 0 ? "unparsed" : { value: text.slice(at + 1, close), end: close };
  }
  if (char === '"') return doubleQuoted(text, at);
  if (char !== "\\") return { value: char, end: at };
  const next = text[at + 1];
  return next === undefined ? "unparsed" : { value: next, end: at + 1 };
}

/** The words the shell passes for `text`, up to its first operator or comment. */
export function words(text: string, home: string): Words {
  const found: string[] = [];
  let word: string | undefined;
  let tilde = false;
  const skip = (reason: Reason): Words => ({ words: found, skip: reason });
  const end = () => {
    if (word === undefined) return;
    found.push(tilde && (word === "~" || word.startsWith("~/")) ? home + word.slice(1) : word);
    word = undefined;
  };
  for (let at = 0; at < text.length; at++) {
    const char = text[at] ?? "";
    if (char === "\\" && text[at + 1] === "\n") at++; // a continued line
    else if (char === " " || char === "\t") end();
    else if (STOP.has(char)) {
      // `2>file`: the digits name the stream, not a word.
      if ((char === ">" || char === "<") && /^\d+$/u.test(word ?? "")) word = undefined;
      break;
    } else if (char === "#" && word === undefined) break;
    else if (char === "$" || char === "`") return skip("variable");
    else if ("*?[".includes(char)) return skip("pattern");
    else {
      if (word === undefined) [word, tilde] = ["", char === "~"];
      const part = piece(text, at);
      if (typeof part === "string") return skip(part);
      if (part.value.includes("\0")) return skip("unparsed");
      word += part.value;
      at = part.end;
    }
  }
  end();
  return { words: found };
}

type Excluded = Extract<Context, { excluded: string }>["excluded"];
type Mention = Words | { excluded: Excluded };
type Account = (command: string, folder: string, force?: Reason) => void;

export class AccountingError extends Error {}

/** Every lexical mention produces one replay candidate, exclusion or unresolved call. */
export function orchCalls(command: string, home: string, force?: Reason): Mention[] {
  const mentions = sites(command);
  if (force === "unparsed") return mentions.map(() => ({ words: [], skip: force }));
  if (mentions.length === 0) return [];
  const shell = contexts(command, mentions);
  return mentions.map(({ end, alias }, at) => {
    const context = shell[at];
    if (context !== undefined && "excluded" in context) return context;
    if (alias === true || (context?.candidate === false && context.variable === true))
      return { words: [], skip: "variable" };
    if (context?.candidate !== true) return { words: [], skip: "unparsed" };
    const tail = command.slice(end).replace(/^["']/u, "");
    const call = words(tail, home);
    if (force !== undefined) return { ...call, skip: force };
    if (call.skip !== undefined) return call;
    if (context.stdinUnknown || redirectsInput(tail) || call.words.length === 0)
      return { ...call, skip: "unparsed" };
    if (call.words.length === 1 && call.words[0] === "--self-check") return { excluded: "probe" };
    return call;
  });
}

function excludedCounts(): Record<Excluded, number> {
  return { assignment: 0, comment: 0, heredoc: 0, inspection: 0, quoted: 0, probe: 0 };
}

/** Check one command before grouping calls, so errors in different commands cannot cancel out. */
function accounted(command: string, mentions: readonly Mention[]): number {
  const total = countMentions(command);
  if (total === mentions.length) return total;
  const excluded = mentions.filter((mention) => "excluded" in mention).length;
  const unresolved = mentions.filter((mention) => "skip" in mention).length;
  const replayed = mentions.length - excluded - unresolved;
  throw new AccountingError(
    `CLI mention accounting mismatch: ${total} mentions, ${replayed} replayed, ${excluded} excluded, ${unresolved} unresolved`,
  );
}

const record = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const text = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;

/** Each node of the tree under `node`, parents first. */
function* nodes(node: unknown): Generator<Node> {
  if (typeof node !== "object" || node === null) return;
  if (typeof (node as Node).type === "string") yield node as Node;
  for (const value of Object.values(node)) yield* nodes(value);
}

/** The value of the object's last `name` property: null when a spread or a computed key may set
 *  it, and undefined when nothing does. */
function valueOf(object: Node, name: string): Node | null | undefined {
  let found: Node | null | undefined;
  for (const entry of object["properties"] as Node[]) {
    const key = entry["key"] as Node | undefined;
    if (entry.type !== "Property" || entry["computed"] === true) found = null;
    else if ((key?.type === "Identifier" ? key["name"] : key?.["value"]) === name)
      found = entry["value"] as Node;
  }
  return found;
}

/** A string literal's value, or a template's text with each `${…}` as written and whether it has
 *  one; undefined for anything else. */
function literal(node: Node, given: string): { text: string; variable: boolean } | undefined {
  const value = node["value"];
  if (node.type === "Literal")
    return typeof value === "string" ? { text: value, variable: false } : undefined;
  if (node.type !== "TemplateLiteral") return undefined;
  // A template that is not tagged has no escape JavaScript cannot read, so it is always cooked.
  const parts = (node["quasis"] as Node[]).map(
    (quasi) => (quasi["value"] as { cooked: string }).cooked,
  );
  const holes = (node["expressions"] as Node[]).map(
    ({ start, end }) => `\${${given.slice(start, end)}}`,
  );
  return {
    text: parts.map((part, at) => (holes[at - 1] ?? "") + part).join(""),
    variable: holes.length > 0,
  };
}

/** The folder of an object's call: its `workdir` string or template, against `cwd` when that is
 *  absolute; `cwd` without one; undefined when the cell computes it. */
function folderOf(object: Node, cwd: string, given: string): string | undefined {
  const value = valueOf(object, "workdir");
  if (value === undefined) return cwd;
  const folder = value === null ? undefined : literal(value, given);
  if (folder === undefined || folder.variable) return undefined;
  return isAbsolute(cwd) || isAbsolute(folder.text) ? resolve(cwd, folder.text) : "";
}

/** Account for literal command strings and for unresolved mentions elsewhere in an exec cell. */
function cellCalls(given: string, cwd: string, account: Account): void {
  const { program, errors } = parseSync("cell.js", given);
  if (errors.length > 0) return account(given, cwd, "unparsed");
  let rest = given;
  for (const node of nodes(program)) {
    const value = node.type === "ObjectExpression" ? valueOf(node, "cmd") : undefined;
    const line = value ? literal(value, given) : undefined;
    if (!value || line === undefined) continue;
    rest = rest.slice(0, value.start) + " ".repeat(value.end - value.start) + rest.slice(value.end);
    const at = folderOf(node, cwd, given);
    account(line.text, at ?? cwd, line.variable || at === undefined ? "variable" : undefined);
  }
  account(rest, cwd, "unparsed");
}

/** A Codex tool call's calls: JSON arguments, or an exec cell. */
function codexCalls(payload: Record<string, unknown>, cwd: string, account: Account): void {
  const given = text(payload["arguments"]) ?? text(payload["input"]) ?? "";
  let args;
  try {
    args = record(JSON.parse(given));
  } catch {
    // Named custom tools other than exec do not contain shell commands.
    const name = text(payload["name"]);
    if (name === undefined || /(?:^|[.])exec$/u.test(name)) cellCalls(given, cwd, account);
    return;
  }
  const command = args["cmd"] ?? args["command"];
  const line: unknown = Array.isArray(command) ? (command as unknown[]).at(-1) : command;
  if (typeof line === "string") account(line, text(args["workdir"]) ?? cwd);
}

function agyCalls(tools: readonly unknown[], cwd: string, account: Account) {
  for (const tool of tools) {
    const item = record(tool);
    if (item["name"] !== "run_command") continue;
    const args = record(item["args"]);
    const command = text(args["CommandLine"]);
    if (command !== undefined) account(command, text(args["Cwd"]) ?? cwd);
  }
}

function callsIn(given: string, since: number, account: Account): void {
  let cwd = "";
  for (const line of given.split("\n")) {
    let row: Record<string, unknown>;
    try {
      row = record(JSON.parse(line));
    } catch {
      continue;
    }
    const payload = record(row["payload"]);
    cwd = text(payload["cwd"]) ?? cwd;
    const when = text(row["timestamp"]) ?? text(row["created_at"]) ?? "";
    if (!(Date.parse(when) >= since)) continue;
    if (Array.isArray(row["tool_calls"])) agyCalls(row["tool_calls"], cwd, account);
    else if (row["type"] === "assistant") {
      const content = record(row["message"])["content"];
      for (const block of Array.isArray(content) ? content : []) {
        const command = text(record(record(block)["input"])["command"]);
        if (command !== undefined) account(command, text(row["cwd"]) ?? "");
      }
    } else if (["function_call", "custom_tool_call"].includes(String(payload["type"])))
      codexCalls(payload, cwd, account);
  }
}

interface Extracted {
  calls: Found[];
  unresolved: Found[];
  excluded: Record<Excluded, number>;
  mentions: number;
  unreadable: number;
}

/** The recent command mentions in the supplied transcripts, with repeated calls grouped. */
export function extract(roots: readonly string[], since: number, home: string): Extracted {
  let unreadable = 0;
  let mentions = 0;
  const excluded = excludedCounts();
  const seen = new Map<string, { argv: string[]; cwd: string; count: number; skip?: Reason }>();
  const account: Account = (command, cwd, force) => {
    const found = orchCalls(command, home, force);
    mentions += accounted(command, found);
    for (const mention of found) {
      if ("excluded" in mention) {
        excluded[mention.excluded]++;
        continue;
      }
      const { words: argv, skip } = mention;
      const key = JSON.stringify([argv, cwd, skip ?? null]);
      const known = seen.get(key) ?? { argv, cwd, count: 0, ...(skip && { skip }) };
      known.count++;
      seen.set(key, known);
    }
  };
  for (const root of roots)
    for (const name of globSync("**/*.jsonl", { cwd: root }).sort()) {
      if (root.endsWith("/antigravity-acp/brain") && /(?:^|\/)transcript\.jsonl$/u.test(name))
        continue;
      const path = join(root, name);
      let given: string;
      try {
        const entry = lstatSync(path, { throwIfNoEntry: false });
        if (entry?.isFile() !== true) throw new Error("not a regular file");
        if (entry.mtimeMs <= since) continue;
        given = readFileSync(path, "utf8");
      } catch {
        unreadable++;
        continue;
      }
      callsIn(given, since, account);
    }
  const all: Found[] = [...seen.values()];
  return {
    calls: all.filter((call) => call.skip === undefined),
    unresolved: all.filter((call) => call.skip !== undefined),
    excluded,
    mentions,
    unreadable,
  };
}
