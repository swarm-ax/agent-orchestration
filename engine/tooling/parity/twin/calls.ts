// #617 twin replay T3a: the real calls to replay, from Claude transcripts and Codex sessions changed
// inside the window. Each `scripts/orch` in a tool call's command line gives the words the shell
// would pass, up to the first operator; a here-document's body is input, not a call. A call the
// shell would expand (a variable, a command substitution, a pattern) or that does not parse is
// skipped, keeping the words before it so it is counted by command. A Codex `exec` cell's `cmd:`
// template is read like a string, a variable when it holds `${`; a cell whose text calls orch but
// gives no call is counted as unparsed. A cell call runs in the `workdir:` of its own object, a
// variable when the cell computes it. The values stay in memory: nothing here writes.
import { globSync, lstatSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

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
const ORCH = /scripts\/orch(?:\.py)?["']?[ \t]+/gu;
const CMD = /\bcmd:\s*(?:("(?:[^"\\]|\\.)*")|`((?:[^`\\]|\\.)*)`)/gu;
const HEREDOC = /(?<!<)<<(-?)[ \t]*(["']?)(\w+)\2/gu;
const VALUE = /"(?:[^"\\]|\\.)*"|`(?:[^`\\]|\\.)*`|[^,{}"'`]*/u.source;
const ENTRY = new RegExp(String.raw`(\w+)\s*:\s*(${VALUE})`, "gu");
const AFTER = new RegExp(String.raw`\s*,\s*(\w+)\s*:\s*(${VALUE})`, "uy");
const BEFORE = new RegExp(String.raw`((?:\s*\w+\s*:\s*(?:${VALUE})\s*,)*)\s*$`, "u");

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

/** `line` without the bodies of its here-documents, up to each closing line or the end. */
function withoutBodies(line: string): string {
  const kept: string[] = [];
  const open: { word: string; tabs: boolean }[] = [];
  for (const row of line.split("\n")) {
    const body = open[0];
    if (body === undefined) {
      kept.push(row);
      for (const [, dash, , word = ""] of row.matchAll(HEREDOC))
        open.push({ word, tabs: dash === "-" });
    } else if ((body.tabs ? row.replace(/^\t+/u, "") : row) === body.word) open.shift();
  }
  return kept.join("\n");
}

/** The words after each `scripts/orch` in a command line; a call without words is no call. */
export function orchCalls(line: string, home: string): Words[] {
  const shown = withoutBodies(line);
  return [...shown.matchAll(ORCH)]
    .map((match) => words(shown.slice(match.index + match[0].length), home))
    .filter((call) => call.words.length > 0 || call.skip !== undefined);
}

const record = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const text = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;

const unescaped = (template: string) =>
  template.replaceAll(/\\(.)/gsu, (_, char: string) => (char === "n" ? "\n" : char));

/** A `cmd:` string or template's calls; a template with `${` is a variable. */
function cellCalls(quoted: string | undefined, template: string | undefined, home: string) {
  if (template === undefined) {
    try {
      return orchCalls(String(JSON.parse(quoted ?? "")), home);
    } catch {
      return [];
    }
  }
  const calls = orchCalls(unescaped(template), home);
  return template.includes("${")
    ? calls.map((call) => ({ ...call, skip: "variable" as const }))
    : calls;
}

/** The folder of the cell call whose `cmd:` spans `start` to `end`: the `workdir:` string or
 *  template of the same object against `cwd`, `cwd` without one, or undefined when computed. */
function folderOf(given: string, start: number, end: number, cwd: string): string | undefined {
  const entries = [...(BEFORE.exec(given.slice(0, start))?.[1] ?? "").matchAll(ENTRY)];
  AFTER.lastIndex = end;
  for (let entry = AFTER.exec(given); entry !== null; entry = AFTER.exec(given))
    entries.push(entry);
  const value = entries.find(([, key]) => key === "workdir")?.[2];
  if (value === undefined) return cwd;
  if (value.startsWith("`") && !value.includes("${"))
    return resolve(cwd, unescaped(value.slice(1, -1)));
  try {
    const folder: unknown = JSON.parse(value);
    return typeof folder === "string" ? resolve(cwd, folder) : undefined;
  } catch {
    return undefined;
  }
}

/** A Codex tool call's calls: JSON arguments, or `cmd:` strings and templates in an `exec` cell,
 *  which counts as unparsed when its text calls orch but gives no call. */
function codexCalls(
  payload: Record<string, unknown>,
  cwd: string,
  home: string,
): [Words, string][] {
  const given = text(payload["arguments"]) ?? text(payload["input"]) ?? "";
  try {
    const args = record(JSON.parse(given));
    const command = args["cmd"] ?? args["command"];
    const line: unknown = Array.isArray(command) ? (command as unknown[]).at(-1) : command;
    const at = text(args["workdir"]) ?? cwd;
    return typeof line === "string" ? orchCalls(line, home).map((call) => [call, at]) : [];
  } catch {
    const calls = [...given.matchAll(CMD)].flatMap((match): [Words, string][] => {
      const at = folderOf(given, match.index, match.index + match[0].length, cwd);
      return cellCalls(match[1], match[2], home).map((call) =>
        at === undefined ? [{ ...call, skip: "variable" }, cwd] : [call, at],
      );
    });
    if (calls.length === 0 && given.search(ORCH) >= 0)
      calls.push([{ words: [], skip: "unparsed" }, cwd]);
    return calls;
  }
}

/** The calls, with their folders, of the tool calls in one transcript made since `since`. */
function callsIn(path: string, since: number, home: string): [Words, string][] {
  const found: [Words, string][] = [];
  let cwd = "";
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.includes("scripts/orch") && !line.includes('"cwd"')) continue;
    let row: Record<string, unknown>;
    try {
      row = record(JSON.parse(line));
    } catch {
      continue;
    }
    const payload = record(row["payload"]);
    cwd = text(payload["cwd"]) ?? cwd;
    if (!line.includes("scripts/orch") || !(Date.parse(text(row["timestamp"]) ?? "") >= since))
      continue;
    if (row["type"] === "assistant") {
      const content = record(row["message"])["content"];
      for (const block of Array.isArray(content) ? content : []) {
        const command = text(record(record(block)["input"])["command"]);
        const at = text(row["cwd"]) ?? "";
        if (command !== undefined)
          found.push(...orchCalls(command, home).map((call): [Words, string] => [call, at]));
      }
    } else if (["function_call", "custom_tool_call"].includes(String(payload["type"])))
      found.push(...codexCalls(payload, cwd, home));
  }
  return found;
}

/** The calls in the `*.jsonl` files under `roots` changed since `since`, once per distinct call,
 *  and how many of those are not regular files it can read. */
export function extract(
  roots: readonly string[],
  since: number,
  home: string,
): { calls: Found[]; skipped: Found[]; unreadable: number } {
  let unreadable = 0;
  const seen = new Map<string, { argv: string[]; cwd: string; count: number; skip?: Reason }>();
  for (const root of roots)
    for (const name of globSync("**/*.jsonl", { cwd: root }).sort()) {
      const path = join(root, name);
      const entry = lstatSync(path, { throwIfNoEntry: false });
      if (entry?.isFile() === true && entry.mtimeMs <= since) continue;
      let calls: [Words, string][] = [];
      try {
        if (entry?.isFile() !== true) throw new Error("not a regular file");
        calls = callsIn(path, since, home);
      } catch {
        unreadable++;
      }
      for (const [{ words: argv, skip }, cwd] of calls) {
        const key = JSON.stringify([argv, cwd, skip ?? null]);
        const known = seen.get(key) ?? { argv, cwd, count: 0, ...(skip && { skip }) };
        known.count++;
        seen.set(key, known);
      }
    }
  const all: Found[] = [...seen.values()];
  const skipped = all.filter((call) => call.skip);
  return { calls: all.filter((call) => !call.skip), skipped, unreadable };
}
