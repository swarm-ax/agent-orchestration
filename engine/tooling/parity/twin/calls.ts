// #617 twin replay T3a: the real calls to replay, from Claude transcripts and Codex sessions changed
// inside the window. Each `scripts/orch` in a tool call's command line gives the words the shell
// would pass, up to the first operator; a here-document's body is input, not a call. A call the
// shell would expand (a variable, a command substitution, a pattern) or that does not parse is
// skipped, keeping the words before it so it is counted by command. A Codex `exec` cell is read as
// JavaScript: each object's `cmd` string or template is a command line, a variable when the
// template holds `${…}`, run in the object's `workdir` string or template, a variable when the cell
// computes it. A cell that does not parse never ran, and one whose text outside the commands read
// calls orch but gives no call is counted as unparsed. A call of exactly `--self-check` is the
// native binary's own probe, not an `orch.py` call, so it is only counted as excluded. The values
// stay in memory: nothing here writes.
import { globSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { isAbsolute, join, resolve } from "node:path";

import {
  HEREDOC,
  needsStdin,
  ORCH_PATH,
  recoverStdin,
  resolvePrefix,
  resolveVarAt,
  type Env,
} from "./shell-resolve.ts";

export type Reason = "variable" | "pattern" | "unparsed";
export type Words = { readonly words: string[]; readonly skip?: Reason; readonly stdin?: string };

/** One distinct call (words and folder) and how many times it was made. */
export interface Found {
  readonly argv: readonly string[];
  readonly cwd: string;
  readonly count: number;
  readonly skip?: Reason;
  readonly stdin?: string;
}

const STOP = new Set([";", "|", "&", "<", ">", "(", ")", "\n"]);
const ESCAPED = new Set(["\\", '"', "$", "`", "\n"]);
const ORCH = /scripts\/orch(?:\.py)?["']?[ \t]+/gu;
const ALIAS_CALL = /(["']?)\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))\1[ \t]+/gu;
const ALIAS_PREFIX = /^[ \t]*(?:(?:\S*\/)?python3(?:[ \t]+-[A-Za-z]+)*[ \t]+)?$/u;

type Node = { readonly type: string; readonly start: number; readonly end: number } & Record<
  string,
  unknown
>;
type Parse = (name: string, text: string) => { program: Node; errors: readonly unknown[] };
// The JavaScript parser the engine's tooling already has, through knip.
const knip = realpathSync(join(import.meta.dirname, "../../../node_modules/knip/package.json"));
const { parseSync } = createRequire(knip)("oxc-parser") as { parseSync: Parse };

/** The double-quoted piece that opens at `at`: its value and its closing quote. */
function doubleQuoted(
  text: string,
  open: number,
  env: Env,
): { value: string; end: number } | Reason {
  let value = "";
  let at = open + 1;
  for (; text[at] !== '"'; at++) {
    const inner = text[at];
    if (inner === undefined) return "unparsed";
    if (inner === "`") return "variable";
    if (inner === "$") {
      const hit = resolveVarAt(text, at, env);
      if (hit === undefined) return "variable";
      value += hit.value;
      at = hit.end;
      continue;
    }
    const next = text[at + 1] ?? "";
    if (inner !== "\\" || !ESCAPED.has(next)) value += inner;
    else if (text[++at] !== "\n") value += next;
  }
  return { value, end: at };
}

/** The piece of a word at `at` (quoted, escaped or one plain character) and where it ends. */
function piece(text: string, at: number, env: Env): { value: string; end: number } | Reason {
  const char = text[at] ?? "";
  if (char === "'") {
    const close = text.indexOf("'", at + 1);
    return close < 0 ? "unparsed" : { value: text.slice(at + 1, close), end: close };
  }
  if (char === '"') return doubleQuoted(text, at, env);
  if (char === "$") {
    const hit = resolveVarAt(text, at, env);
    if (hit === undefined || hit.value === "" || /[\s*?[]/u.test(hit.value)) return "variable";
    return hit;
  }
  if (char !== "\\") return { value: char, end: at };
  const next = text[at + 1];
  return next === undefined ? "unparsed" : { value: next, end: at + 1 };
}

/** The words the shell passes for `text`, up to its first operator or comment. */
export function words(text: string, home: string, env: Env = Object.create(null) as Env): Words {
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
    else if (char === "`") return skip("variable");
    else if ("*?[".includes(char)) return skip("pattern");
    else {
      if (word === undefined) [word, tilde] = ["", char === "~"];
      const part = piece(text, at, env);
      if (typeof part === "string") return skip(part);
      if (part.value.includes("\0")) return skip("unparsed");
      word += part.value;
      at = part.end;
    }
  }
  end();
  return { words: found };
}

/** `line` without the bodies of its here-documents, plus the original row index of each kept row. */
function withoutBodies(line: string): { shown: string; rawRows: string[]; rawIndexOf: number[] } {
  const rawRows = line.split("\n");
  const kept: string[] = [];
  const rawIndexOf: number[] = [];
  const open: { word: string; tabs: boolean }[] = [];
  for (let i = 0; i < rawRows.length; i++) {
    const row = rawRows[i] ?? "";
    const body = open[0];
    if (body === undefined) {
      kept.push(row);
      rawIndexOf.push(i);
      for (const [, dash, , word = ""] of row.matchAll(HEREDOC))
        open.push({ word, tabs: dash === "-" });
    } else if ((body.tabs ? row.replace(/^\t+/u, "") : row) === body.word) open.shift();
  }
  return { shown: kept.join("\n"), rawRows, rawIndexOf };
}

/** The words after each `scripts/orch` in a command line; a call without words is no call. */
export function orchCalls(line: string, home: string): Words[] {
  return extractLine(line, "", home).map(([call]) => call);
}

function callSites(shown: string): { index: number; end: number; alias?: string }[] {
  const sites: { index: number; end: number; alias?: string }[] = [];
  for (const m of shown.matchAll(ORCH)) sites.push({ index: m.index, end: m.index + m[0].length });
  for (const m of shown.matchAll(ALIAS_CALL)) {
    const before =
      shown
        .slice(0, m.index)
        .split(/[;\n&|({]/u)
        .at(-1) ?? "";
    if (!ALIAS_PREFIX.test(before)) continue;
    if (sites.some((s) => m.index >= s.index && m.index < s.end)) continue;
    sites.push({ index: m.index, end: m.index + m[0].length, alias: m[2] ?? m[3] ?? "" });
  }
  return sites.sort((a, b) => a.index - b.index);
}

function extractLine(line: string, cwd: string, home: string): [Words, string][] {
  const { shown, rawRows, rawIndexOf } = withoutBodies(line);
  const out: [Words, string][] = [];
  for (const site of callSites(shown)) {
    const { env, here, badCwd, aliases } = resolvePrefix(shown.slice(0, site.index), cwd, home);
    if (site.alias !== undefined) {
      const target = Object.hasOwn(env, site.alias) ? env[site.alias] : undefined;
      if (target === undefined || !ORCH_PATH.test(target)) {
        if (aliases.has(site.alias)) out.push([{ words: [], skip: "unparsed" }, here]);
        continue;
      }
    }
    let call = words(shown.slice(site.end), home, env);
    if (call.words.length === 0 && call.skip === undefined) continue;
    if (badCwd && call.skip === undefined) call = { words: call.words, skip: "variable" };
    if (call.skip === undefined && needsStdin(call.words)) {
      const lineStart = shown.lastIndexOf("\n", site.index) + 1;
      const lineEnd = shown.indexOf("\n", site.index);
      const header = shown.slice(lineStart, lineEnd < 0 ? shown.length : lineEnd);
      const shownRow = shown.slice(0, lineStart).split("\n").length - 1;
      const stdin = recoverStdin(
        rawRows,
        rawIndexOf[shownRow] ?? 0,
        header,
        site.index - lineStart,
        env,
      );
      call = stdin === undefined ? { words: call.words, skip: "variable" } : { ...call, stdin };
    }
    out.push([call, here]);
  }
  return out;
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

/** An `exec` cell's calls, from each object's `cmd` string or template, in its folder. */
function cellCalls(given: string, cwd: string, home: string): [Words, string][] {
  const { program, errors } = parseSync("cell.js", given);
  if (errors.length > 0) return [];
  const calls: [Words, string][] = [];
  let rest = given;
  for (const node of nodes(program)) {
    const value = node.type === "ObjectExpression" ? valueOf(node, "cmd") : undefined;
    const line = value ? literal(value, given) : undefined;
    if (!value || line === undefined) continue;
    rest = rest.slice(0, value.start) + " ".repeat(value.end - value.start) + rest.slice(value.end);
    const at = folderOf(node, cwd, given);
    for (const call of orchCalls(line.text, home))
      calls.push([
        line.variable || at === undefined ? { ...call, skip: "variable" } : call,
        at ?? cwd,
      ]);
  }
  if (calls.length === 0 && rest.search(ORCH) >= 0)
    calls.push([{ words: [], skip: "unparsed" }, cwd]);
  return calls;
}

/** A Codex tool call's calls: JSON arguments, or an `exec` cell's. */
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
    return typeof line === "string" ? extractLine(line, at, home) : [];
  } catch {
    return cellCalls(given, cwd, home);
  }
}

function agyCalls(tools: readonly unknown[], cwd: string, home: string): [Words, string][] {
  const out: [Words, string][] = [];
  for (const tool of tools) {
    const item = record(tool);
    if (item["name"] !== "run_command") continue;
    const args = record(item["args"]);
    const command = text(args["CommandLine"]);
    if (command !== undefined) out.push(...extractLine(command, text(args["Cwd"]) ?? cwd, home));
  }
  return out;
}

/** The calls, with their folders, of the tool calls in one transcript made since `since`. */
function callsIn(path: string, since: number, home: string): [Words, string][] {
  if (path.endsWith("/transcript.jsonl") || path === "transcript.jsonl") return [];
  const found: [Words, string][] = [];
  let cwd = "";
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const hasOrch = line.includes("scripts/orch") || line.includes("orch.py");
    if (!hasOrch && !line.includes('"cwd"')) continue;
    let row: Record<string, unknown>;
    try {
      row = record(JSON.parse(line));
    } catch {
      continue;
    }
    const payload = record(row["payload"]);
    cwd = text(payload["cwd"]) ?? cwd;
    const when = text(row["timestamp"]) ?? text(row["created_at"]) ?? "";
    if (!hasOrch || !(Date.parse(when) >= since)) continue;
    if (row["type"] === "assistant") {
      const content = record(row["message"])["content"];
      for (const block of Array.isArray(content) ? content : []) {
        const command = text(record(record(block)["input"])["command"]);
        if (command !== undefined)
          found.push(...extractLine(command, text(row["cwd"]) ?? "", home));
      }
    } else if (["function_call", "custom_tool_call"].includes(String(payload["type"])))
      found.push(...codexCalls(payload, cwd, home));
    else if (Array.isArray(row["tool_calls"]))
      found.push(...agyCalls(row["tool_calls"], cwd, home));
  }
  return found;
}

/** The calls in the `*.jsonl` files under `roots` changed since `since`, once per distinct call,
 *  how many of those are not regular files it can read, and how many `--self-check` probes it left
 *  out. */
export function extract(
  roots: readonly string[],
  since: number,
  home: string,
): { calls: Found[]; skipped: Found[]; unreadable: number; probes: number } {
  let [unreadable, probes] = [0, 0];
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
      for (const [{ words: argv, skip, stdin }, cwd] of calls) {
        if (skip === undefined && argv.length === 1 && argv[0] === "--self-check") {
          probes++;
          continue;
        }
        const key = JSON.stringify([argv, cwd, skip ?? null, stdin ?? null]);
        const known = seen.get(key) ?? {
          argv,
          cwd,
          count: 0,
          ...(skip && { skip }),
          ...(stdin !== undefined && { stdin }),
        };
        known.count++;
        seen.set(key, known);
      }
    }
  const all: Found[] = [...seen.values()];
  const skipped = all.filter((call) => call.skip);
  return { calls: all.filter((call) => !call.skip), skipped, unreadable, probes };
}
