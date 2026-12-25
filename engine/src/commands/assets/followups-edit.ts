// Targeted line-editing primitives for `followups` in assets.yaml (#618 K2c).
// Ports `_edit_followups` and `_followup_comments` (orch_followups.py) plus the
// helpers they call from orch_assets_edit.py byte for byte, with no YAML dump.
import {
  lstrip,
  parseYaml,
  rstrip,
  splitKey,
  splitLines,
  strip,
  stripComment,
  unquoted,
  type YamlMap,
  type YamlValue,
} from "../../core/yaml.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { casefold } from "../../plan-catalog/states.ts";

export type EditFollowupsResult =
  | { status: "ok"; changed: boolean; lines: string[]; text: string }
  | {
      status: "error";
      reason: "multiline-flow" | "invalid-followups" | "not-a-mapping";
      message: string;
    }
  | { status: "defer"; reason: string };

class RenderDefer extends Error {}

const UNUSUAL_SEP = pythonRegex(String.raw`[\x0b\x0c\x1c\x1d\x1e\x85\u2028\u2029]`);
const CONTROL_CHARS = pythonRegex(String.raw`[\x00-\x08\x0e-\x1f\x7f]`);
const UPDATED_LINE = pythonRegex(String.raw`^updated:\s*`);
const VERSION_LINE = pythonRegex(String.raw`^version:\s*`);
const SAFE_SCALAR = pythonRegex(String.raw`^[A-Za-z0-9._:+/-]+\Z`);
const FOLLOWUPS_HEADING = pythonRegex(
  String.raw`^followups:\s*(?:#.*)?$|^followups:\s*\[\s*\]\s*(?:#.*)?$`,
);
const LEADING_SPACES = pythonRegex("^ *");
const UNSAFE_SCALARS = new Set(["", "true", "false", "null", "~"]);

const stripPrefix = (text: string, prefix: string): string =>
  text.startsWith(prefix) ? text.slice(prefix.length) : text;

function hasYamlNodeSyntax(lines: readonly string[]): boolean {
  for (const raw of lines) {
    const line = stripComment(raw);
    const plain = new Set(unquoted(line));
    for (const index of plain) {
      const char = line[index] ?? "";
      if (!"&*!|>".includes(char)) continue;
      if (index === 0) return true;
      const before = line[index - 1] ?? "";
      if (before === " " || before === "\t" || ":,[{".includes(before)) return true;
    }
  }
  return false;
}

function deferredShape(text: string): string | undefined {
  if (text.includes("\ufeff")) return "BOM";
  if (text.includes("\r")) return "CR line ending";
  if (UNUSUAL_SEP.test(text)) return "unusual line separator";
  if (CONTROL_CHARS.test(text)) return "control character";
  return undefined;
}

function hasMultilineFlowFollowups(lines: readonly string[]): boolean {
  const start = lines.findIndex((line) => line.startsWith("followups:"));
  if (start < 0) return false;
  const data = stripComment(lines[start] ?? "");
  const rest = strip(data.slice("followups:".length));
  if (rest.startsWith("[") && !rest.endsWith("]")) return true;
  if (rest !== "") return false;
  for (let i = start + 1; i < lines.length; i++) {
    const next = lstrip(stripComment(lines[i] ?? ""));
    if (next === "") continue;
    return next.startsWith("[") && !next.endsWith("]");
  }
  return false;
}

function updateTopUpdated(lines: string[], nowIso: string): void {
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (UPDATED_LINE.test(line)) {
      lines[i] = `updated: ${nowIso}${line.slice(stripComment(line).length)}`;
      return;
    }
  }
  for (let i = 0; i < lines.length; i++) {
    if (VERSION_LINE.test(lines[i] ?? "")) {
      lines.splice(i + 1, 0, `updated: ${nowIso}`);
      return;
    }
  }
  lines.unshift(`updated: ${nowIso}`);
}

function followupsSpan(lines: readonly string[]): [number, number] | undefined {
  const start = lines.findIndex((line) => FOLLOWUPS_HEADING.test(line));
  if (start >= 0) {
    let end = start + 1;
    while (end < lines.length) {
      const line = lines[end] ?? "";
      if (strip(line) !== "" && !line.startsWith(" ") && !line.startsWith("#")) break;
      end++;
    }
    while (
      end > start + 1 &&
      (strip(lines[end - 1] ?? "") === "" || (lines[end - 1] ?? "").startsWith("#"))
    )
      end--;
    return [start, end];
  }
  const fallback = lines.findIndex((line) => line.startsWith("followups:"));
  return fallback >= 0 ? [fallback, fallback + 1] : undefined;
}

function hasUnexactFollowupNumber(lines: readonly string[]): boolean {
  const span = followupsSpan(lines);
  if (span === undefined) return false;
  const rawNumbers: string[] = [];
  parseYaml(lines.slice(span[0], span[1]).join("\n"), {
    pythonNumerals: true,
    number: (raw) => {
      rawNumbers.push(raw);
    },
  });
  return rawNumbers.some((raw) => {
    const n = Number(raw);
    return String(n) !== raw || (raw.includes(".") && n !== 0 && Math.abs(n) < 1e-4);
  });
}

function hasDuplicateProviderId(assets: YamlMap): boolean {
  const providers = assets.get("providers");
  if (!Array.isArray(providers)) return false;
  const seen = new Set<string>();
  for (const entry of providers) {
    const id = entry instanceof Map ? entry.get("id") : undefined;
    if (typeof id !== "string" || id === "") continue;
    const key = casefold(id);
    if (seen.has(key)) return true;
    seen.add(key);
  }
  return false;
}

function hasHarnessOverride(assets: YamlMap): boolean {
  const harnesses = assets.get("harnesses");
  if (!(harnesses instanceof Map)) return false;
  for (const scope of harnesses.values())
    if (scope instanceof Map && (scope.has("providers") || scope.has("aliases"))) return true;
  return false;
}

function yamlScalar(value: YamlValue): string {
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") return Object.is(value, -0) ? "-0.0" : String(value);
  if (value !== null && typeof value === "object")
    throw new RenderDefer("unsupported nested followup value");
  const text = value ?? "None";
  if (UNSAFE_SCALARS.has(text) || !SAFE_SCALAR.test(text)) return `"${text.replaceAll('"', "'")}"`;
  return text;
}

function formatEntryValue(ind: number, key: string, value: YamlValue): string[] | string {
  if (Array.isArray(value)) {
    if (value.length > 0 && value.every((item) => item instanceof Map))
      return formatYamlField(ind + 4, key, value).slice(1);
    return `[${value.map(yamlScalar).join(", ")}]`;
  }
  if (value instanceof Map) {
    const pairs = [...value].map(([dk, dv]) => `"${dk.replaceAll('"', "'")}": ${yamlScalar(dv)}`);
    return `{${pairs.join(", ")}}`;
  }
  return yamlScalar(value);
}

function formatYamlField(ind: number, key: string, values: readonly YamlValue[]): string[] {
  const pad = " ".repeat(ind);
  if (values.length === 0) return [`${pad}${key}: []`];
  if (!values.every((item) => item instanceof Map))
    return [`${pad}${key}: [${values.map(yamlScalar).join(", ")}]`];
  const out = [`${pad}${key}:`];
  for (const item of values) {
    let first = true;
    for (const [ik, iv] of item) {
      if (iv === null) continue;
      const prefix = first ? `${pad}  - ` : `${pad}    `;
      const rendered = formatEntryValue(ind, ik, iv);
      if (Array.isArray(rendered)) {
        out.push(`${prefix}${ik}:`);
        for (const sub of rendered) out.push(sub);
      } else {
        out.push(`${prefix}${ik}: ${rendered}`);
      }
      first = false;
    }
  }
  return out;
}

function keyAtom(value: YamlValue | undefined): string {
  if (value === undefined || value === null) return "n";
  if (typeof value === "boolean") return `d:${value ? 1 : 0}`;
  if (typeof value === "number") return `d:${value === 0 ? 0 : value}`;
  if (typeof value === "string") return `s:${JSON.stringify(value)}`;
  throw new RenderDefer("unhashable followup key field");
}

function followupKey(entry: YamlMap): string {
  const kind = entry.get("kind");
  const needs = kind === "resume" ? null : entry.get("needs");
  return `${keyAtom(kind)}|${keyAtom(entry.get("ref"))}|${keyAtom(needs)}`;
}

function pyEqual(a: YamlValue | undefined, b: YamlValue | undefined): boolean {
  if (a === b) return true;
  if (
    (typeof a === "boolean" || typeof a === "number") &&
    (typeof b === "boolean" || typeof b === "number")
  ) {
    return Number(a) === Number(b);
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, i) => pyEqual(item, b[i]));
  }
  if (a instanceof Map && b instanceof Map) {
    if (a.size !== b.size) return false;
    for (const [key, value] of a) {
      if (!b.has(key) || !pyEqual(value, b.get(key))) return false;
    }
    return true;
  }
  return false;
}

function collectComments(
  sectionLines: readonly string[],
  previous: readonly YamlValue[],
): { inline: Map<YamlValue, Map<string, string>>; notes: string[] } {
  const firstItem = sectionLines.find((line) => lstrip(stripComment(line)).startsWith("- "));
  const indent = firstItem === undefined ? undefined : (LEADING_SPACES.exec(firstItem)?.[0] ?? "");
  const inline = new Map<YamlValue, Map<string, string>>();
  const notes: string[] = [];
  let row = -1;
  for (const line of sectionLines) {
    const data = stripComment(line);
    if (data === "") {
      if (lstrip(line).startsWith("#")) notes.push(line);
      continue;
    }
    if (indent !== undefined && data.startsWith(`${indent}- `)) row++;
    const suffix = rstrip(line.slice(data.length));
    if (lstrip(suffix).startsWith("#") && row >= 0 && row < previous.length) {
      const prevEntry = previous[row];
      if (!(prevEntry instanceof Map))
        throw new RenderDefer("inline comment on non-mapping followup entry");
      const field = stripPrefix(lstrip(data), "- ");
      const key = field.startsWith("{") || field.startsWith("[") ? "" : splitKey(field)[0];
      const byKey = inline.get(prevEntry) ?? new Map<string, string>();
      byKey.set(key, suffix);
      inline.set(prevEntry, byKey);
    }
  }
  return { inline, notes };
}

function matchPrevious(
  entry: YamlValue | undefined,
  row: number,
  previous: readonly YamlValue[],
  followups: readonly YamlValue[],
  original: ReadonlyMap<string, YamlMap>,
  originalIds: ReadonlySet<YamlValue>,
): YamlMap | undefined {
  if (!(entry instanceof Map)) return undefined;
  const byKey = original.get(followupKey(entry));
  if (originalIds.has(entry)) return entry;
  if (byKey !== undefined) return byKey;
  if (previous.length === followups.length) {
    const prevRow = previous[row];
    if (prevRow instanceof Map) {
      const withRef: YamlMap = new Map();
      for (const [k, v] of prevRow) withRef.set(k, v);
      withRef.set("ref", entry.get("ref") ?? null);
      if (pyEqual(withRef, entry)) return prevRow;
    }
  }
  return undefined;
}

function applyFollowupComments(
  sectionLines: readonly string[],
  previous: readonly YamlValue[],
  followups: readonly YamlValue[],
  rendered: readonly string[],
): string[] {
  const { inline, notes } = collectComments(sectionLines, previous);
  const out = [...rendered];
  if (out.length === 0 && notes.length > 0) out.push("followups: []");
  if (out.length > 0) out.splice(1, 0, ...notes);
  if (inline.size === 0 || followups.length === 0) return out;
  const original = new Map<string, YamlMap>();
  for (const entry of previous) {
    if (entry instanceof Map) original.set(followupKey(entry), entry);
  }
  const originalIds = new Set<YamlValue>(previous);
  let row = -1;
  let comments = new Map<string, string>();
  for (let i = 0; i < out.length; i++) {
    const line = out[i] ?? "";
    if (line.startsWith("  - ")) {
      row++;
      const old = matchPrevious(followups[row], row, previous, followups, original, originalIds);
      comments = (old === undefined ? undefined : inline.get(old)) ?? new Map<string, string>();
    }
    if (row >= 0) {
      const key = splitKey(stripPrefix(lstrip(line), "- "))[0];
      const fallback = line.startsWith("  - ") ? (comments.get("") ?? "") : "";
      out[i] = line + (comments.get(key) ?? fallback);
    }
  }
  return out;
}

function joinWithTrailingNewline(lines: readonly string[]): string {
  let joined = lines.join("\n");
  while (joined.endsWith("\n")) joined = joined.slice(0, -1);
  return `${joined}\n`;
}

function followupsOutsideSection(original: readonly string[], raw: YamlValue[]): boolean {
  const definitions = original.filter(
    (line) =>
      !line.startsWith(" ") &&
      ["followups", '"followups"', "'followups'"].includes(strip(splitKey(stripComment(line))[0])),
  ).length;
  if (definitions > 1) return true;
  const span = followupsSpan(original);
  const section =
    span === undefined ? undefined : parseYaml(original.slice(span[0], span[1]).join("\n"));
  return !(section instanceof Map) || !pyEqual(section.get("followups"), raw);
}

function validateDocument(
  text: string,
  original: readonly string[],
): { ok: true; assets: YamlMap; lines: string[]; rawFollowups: YamlValue[] } | EditFollowupsResult {
  const reason = deferredShape(text);
  if (reason !== undefined) return { status: "defer", reason };
  if (hasYamlNodeSyntax(original)) return { status: "defer", reason: "YAML node syntax" };
  const assets = parseYaml(original.join("\n")) ?? new Map<string, YamlValue>();
  if (!(assets instanceof Map))
    return { status: "error", reason: "not-a-mapping", message: "expected a top-level mapping" };
  if (hasDuplicateProviderId(assets)) return { status: "defer", reason: "duplicate provider ID" };
  if (hasHarnessOverride(assets))
    return { status: "defer", reason: "harness provider or alias override" };
  const raw = assets.get("followups");
  if (typeof raw === "string" && raw.startsWith("["))
    return {
      status: "error",
      reason: "multiline-flow",
      message:
        "use a YAML block or one-line flow list for followups; a multi-line flow list is unsupported",
    };
  if (raw !== undefined && raw !== null && !Array.isArray(raw))
    return {
      status: "error",
      reason: "invalid-followups",
      message: "repair the followups list in assets.yaml",
    };
  if (hasMultilineFlowFollowups(original))
    return { status: "defer", reason: "multi-line flow followups" };
  if (Array.isArray(raw) && raw.length > 0 && followupsOutsideSection(original, raw))
    return { status: "defer", reason: "followups outside the editable section" };
  if (hasUnexactFollowupNumber(original))
    return { status: "defer", reason: "numeric literal formatting" };
  return { ok: true, assets, lines: [...original], rawFollowups: raw ?? [] };
}

function applySectionEdit(
  lines: string[],
  previous: readonly YamlValue[],
  followups: readonly YamlValue[],
  nowIso: string,
): void {
  updateTopUpdated(lines, nowIso);
  const span = followupsSpan(lines);
  const rendered = followups.length > 0 ? formatYamlField(0, "followups", followups) : [];
  if (span === undefined) {
    if (rendered.length > 0) lines.push(...rendered);
    return;
  }
  const [fstart, fend] = span;
  const heading = lines[fstart] ?? "";
  const suffix = rstrip(heading.slice(stripComment(heading).length));
  if (lstrip(suffix).startsWith("#")) {
    if (rendered.length === 0) rendered.push("followups: []");
    rendered[0] = (rendered[0] ?? "") + suffix;
  }
  const replacement = applyFollowupComments(
    lines.slice(fstart + 1, fend),
    previous,
    followups,
    rendered,
  );
  lines.splice(fstart, fend - fstart, ...replacement);
}

/**
 * Pure line-editing counterpart of Python's `_edit_followups` context manager.
 * Returns `{ status: "defer" }` for shapes the engine must hand back to Python,
 * `{ status: "error" }` for `_FollowupEditError` / non-mapping documents, or
 * `{ status: "ok", changed, lines, text }` matching Python's bytes exactly.
 */
export function editFollowups(
  text: string,
  nowIso: string,
  mutate: (assets: YamlMap, followups: YamlValue[]) => void,
): EditFollowupsResult {
  const original = splitLines(text);
  const validated = validateDocument(text, original);
  if (!("ok" in validated)) return validated;
  const { assets, lines, rawFollowups } = validated;
  if (lines.length === 0) lines.push("version: 1", `updated: ${nowIso}`);
  if (!lines.some((line) => line.startsWith("providers:"))) lines.push("providers:");
  const previous = [...rawFollowups];
  const followups = [...rawFollowups];
  mutate(assets, followups);
  try {
    if (!pyEqual(followups, previous)) applySectionEdit(lines, previous, followups, nowIso);
  } catch (error) {
    if (error instanceof RenderDefer) return { status: "defer", reason: error.message };
    throw error;
  }
  const changed =
    lines.length !== original.length || lines.some((line, index) => line !== original[index]);
  return {
    status: "ok",
    changed,
    lines,
    text: changed ? joinWithTrailingNewline(lines) : text,
  };
}
