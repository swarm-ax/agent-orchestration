import { isWholeDecimal } from "../../core/assets.ts";
import type { YamlMap, YamlValue } from "../../core/entry.ts";
import {
  ownLineFlow,
  parseYaml,
  splitFlow,
  splitKey,
  splitLines,
  strip,
  stripComment,
  unquoteKey,
  unquoted,
} from "../../core/yaml.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { asMap, harnessView } from "./severity.ts";
import type { SelectionEnv } from "./types.ts";

type Path = readonly string[];
export type Diagnostic = { issue: string; path: Path };
type Line = { indent: number; content: string; tabbed: boolean; number: number };

const leading = pythonRegex("^ *");
const tab = pythonRegex(String.raw`^\s*\t`);
const listMap = pythonRegex(String.raw`^[^\s"'{\[][^:]*:(\s|$)`);
const flowKeyPrefix = pythonRegex(String.raw`^(?:\?\s+|(?:&\S+|!\S*)\s+)+`);
const flowNodePrefix = pythonRegex(String.raw`^(?:(?:&\S+|!\S+)\s+)+(?=[\[{])`);

function linesOf(text: string): Line[] {
  return splitLines(text.startsWith("\ufeff") ? text.slice(1) : text).flatMap((raw, index) => {
    const line = stripComment(raw);
    const content = strip(line);
    if (!content || content.startsWith("%YAML ") || ["---", "..."].includes(content)) return [];
    return [
      {
        indent: leading.exec(line)?.[0].length ?? 0,
        content,
        tabbed: tab.test(line),
        number: index + 1,
      },
    ];
  });
}

const flow = (text: string) => strip(text).replace(flowNodePrefix, "");
const opensFlow = (text: string) => text.startsWith("[") || text.startsWith("{");

function joinFlows(lines: Line[]): Line[] {
  const joined: Line[] = [];
  for (let at = 0; at < lines.length; at++) {
    const line = lines[at];
    if (line === undefined) break;
    const body = flow(line.content.startsWith("- ") ? line.content.slice(2) : line.content);
    let candidate = opensFlow(body) ? body : flow(splitKey(body)[1]);
    let content = line.content;
    const start = at;
    const stack: string[] = [];
    for (let next = at; opensFlow(candidate) || stack.length > 0; next++) {
      for (const index of unquoted(candidate)) {
        const char = candidate.charAt(index);
        if ("[{".includes(char)) stack.push(char === "[" ? "]" : "}");
        else if ("]}".includes(char) && stack.pop() !== char) {
          stack.length = 0;
          candidate = "";
          break;
        }
      }
      if (stack.length === 0) {
        if (candidate.endsWith("]") || candidate.endsWith("}")) at = next;
        break;
      }
      const following = lines[next + 1];
      if (following === undefined || following.indent <= line.indent || following.tabbed) break;
      candidate = following.content;
      content += " " + candidate;
    }
    joined.push(at === start ? line : { ...line, content });
  }
  return joined;
}

function flowDiagnostics(raw: string, path: Path, add: Add): void {
  const text = flow(raw);
  const map = text.startsWith("{") && text.endsWith("}");
  if (!map && !(text.startsWith("[") && text.endsWith("]"))) return;
  const seen = new Set<string>();
  splitFlow(text.slice(1, -1)).forEach((item, index) => {
    const [key, value] = splitKey(strip(item));
    const parent = map ? path : [...path, String(index)];
    const pair =
      !opensFlow(flow(item)) &&
      key !== strip(item) &&
      (value === "" || value !== value.trimStart());
    if (!map && !pair) return flowDiagnostics(item, parent, add);
    const name = unquoteKey(strip(key).replace(flowKeyPrefix, ""));
    const child = [...parent, name];
    if (map && seen.has(name)) add("duplicate key", child);
    seen.add(name);
    flowDiagnostics(value, child, add);
  });
}

function nestedPaths(value: YamlValue, path: Path, add: Add): void {
  if (value instanceof Map) {
    for (const key of value.keys()) {
      const next = [...path, key];
      add("invalid indentation", next);
      nestedPaths(value.get(key) ?? null, next, add);
    }
  } else if (Array.isArray(value)) {
    value.forEach((child, index) => nestedPaths(child, [...path, String(index)], add));
  }
}

type Add = (issue: string, path: Path) => void;

/** Walk the YAML layout to locate diagnostics while the shared reader supplies the values. */
export function assetDiagnostics(text: string): Diagnostic[] {
  const lines = joinFlows(linesOf(text));
  const diagnostics: Diagnostic[] = [];
  const add: Add = (issue, path) => {
    diagnostics.push({ issue, path });
  };
  const ignored = new Map<number, Path>();
  const markIgnored = (start: number, indent: number, path: Path) => {
    const parents = [{ indent, path }];
    for (let at = start; at < lines.length; at++) {
      const line = lines[at];
      if (line === undefined || line.indent <= indent) break;
      while ((parents.at(-1)?.indent ?? -1) >= line.indent) parents.pop();
      const child = [...(parents.at(-1)?.path ?? path), unquoteKey(splitKey(line.content)[0])];
      if (!ignored.has(at)) ignored.set(at, child);
      parents.push({ indent: line.indent, path: child });
    }
  };
  const listBlock = (start: number, indent: number, path: Path): number => {
    let at = start;
    let index = 0;
    for (
      let line = lines[at];
      line?.indent === indent && line.content.startsWith("- ");
      line = lines[at]
    ) {
      const body = line.content.slice(2);
      const child = [...path, String(index++)];
      lines[at] = { ...line, indent: indent + 2, content: body };
      if (listMap.test(body)) at = block(at, indent + 2, child);
      else {
        flowDiagnostics(body, child, add);
        at++;
      }
    }
    return at;
  };
  const block = (start: number, indent: number, path: Path): number => {
    const first = lines[start];
    if (first === undefined) return start;
    const below = lines[start + 1];
    if (
      below &&
      below.indent >= indent &&
      below.content.startsWith(":") &&
      !first.content.includes(":")
    )
      add("split key", [...path, first.content + " " + below.content]);
    if (ownLineFlow(first.content, "{")) {
      add("unsupported flow map", [...path, `line ${first.number}`]);
      flowDiagnostics(first.content, path, add);
      return start + 1;
    }
    if (ownLineFlow(first.content, "[")) {
      flowDiagnostics(first.content, path, add);
      return start + 1;
    }
    let at = start;
    if (first.content.startsWith("- ")) return listBlock(at, indent, path);
    const seen = new Set<string>();
    let child = path;
    for (
      let line = lines[at];
      line?.indent === indent && !line.content.startsWith("- ");
      line = lines[at]
    ) {
      at++;
      const [raw, value] = splitKey(line.content);
      const key = unquoteKey(raw);
      child = [...path, key];
      if (seen.has(key)) add("duplicate key", child);
      seen.add(key);
      if (line.tabbed) add("invalid indentation", child);
      const next = lines[at];
      if (
        strip(value) === "" &&
        next &&
        (next.indent > indent || (next.indent === indent && next.content.startsWith("- ")))
      )
        at = block(at, next.indent, child);
      else flowDiagnostics(value, child, add);
    }
    markIgnored(at, indent, child);
    return at;
  };
  const first = lines[0];
  if (!first) return diagnostics;
  if (
    opensFlow(first.content) ||
    (!first.content.startsWith("- ") && !first.content.includes(":"))
  ) {
    flowDiagnostics(first.content, [], add);
    markIgnored(1, -1, []);
  } else markIgnored(block(0, first.indent, []), -1, []);
  for (const [index, path] of [...ignored].sort(([left], [right]) => left - right)) {
    const content = lines[index]?.content ?? "";
    add("invalid indentation", path);
    add("discarded line", [...path.slice(0, -1), content]);
    if (pythonRegex(String.raw`^[\w.-]+\s*:`).test(content)) {
      const value = strip(splitKey(content)[1]);
      nestedPaths(parseYaml(value), path, add);
    }
  }
  return diagnostics;
}

/** Read a merged Context preference with the numeric type of the original YAML slot. */
export function contextPreferences(
  assets: YamlMap,
  env: SelectionEnv,
  keys: readonly string[],
): (readonly [string, YamlValue | undefined, boolean])[] {
  const { overlay, view } = harnessView(assets, env);
  const context = (preferences: YamlValue | undefined) => asMap(asMap(preferences).get("context"));
  const effective = context(view.get("preferences"));
  const overlayContext = context(overlay);
  const base = context(assets.get("preferences"));
  return keys.map((key) => {
    const value = effective.get(key);
    const source = overlayContext.has(key) ? overlayContext : base;
    return [key, value, isWholeDecimal(source, key)] as const;
  });
}

export function decimalTickInterval(overlay: YamlValue): boolean {
  const tick = asMap(asMap(asMap(overlay).get("routines")).get("tick"));
  return isWholeDecimal(tick, "interval_minutes");
}
