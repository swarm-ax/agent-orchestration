// Byte-faithful port of provider line-editing primitives from orch_assets_edit.py (K2b, #618).
import {
  lstrip,
  splitLines,
  strip,
  stripComment,
  type YamlMap,
  type YamlValue,
} from "../../core/yaml.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { casefold } from "../../plan-catalog/states.ts";
import { deferNow } from "../shared/result.ts";
import {
  admitAssetsMapping,
  admitAssetsText,
  resolvePoolId,
  type AdmitAssetsOptions,
} from "./admit.ts";

export type YamlScalarInput = null | boolean | number | string;
export type YamlFieldValue =
  | YamlScalarInput
  | undefined
  | YamlFieldValue[]
  | ReadonlyMap<string, YamlFieldValue>
  | { readonly [key: string]: YamlFieldValue };
export type ProviderFields =
  | ReadonlyMap<string, YamlFieldValue>
  | Readonly<Record<string, YamlFieldValue>>;

// Rebuild recursive containers in the renderer’s union. Native arrays retain their element layout.
export const toFieldValue = (v: YamlValue): YamlFieldValue => {
  if (!(v instanceof Map)) return Array.isArray(v) ? v.map(toFieldValue) : v;
  const o: Map<string, YamlFieldValue> = new Map();
  v.forEach((x, k) => o.set(k, toFieldValue(x)));
  return o;
};

const SUBSECOND = pythonRegex(String.raw`^(....-..-..T..:..:..)\.[0-9]+(?=[+-])`);
export const displaySecond = (iso: string): string => iso.replace(SUBSECOND, "$1");
const updatedLine = pythonRegex(String.raw`^updated:\s*`);
const versionLine = pythonRegex(String.raw`^version:\s*`);
const emptyList = pythonRegex(String.raw`\[\s*\]`);
const emptyProviders = pythonRegex(String.raw`^providers:\s*\[\s*\]\s*\Z`);
const providersHeader = pythonRegex(String.raw`^providers:\s*(?:#.*)?\Z`);
const plainScalar = pythonRegex(String.raw`^[A-Za-z0-9._:+/-]+\Z`);
const RESERVED = new Set(["", "true", "false", "null", "~"]);
const REGEX_META = ".*+?^${}()|[]\\";

function escapeRegex(text: string): string {
  let escaped = "";
  for (const ch of text) escaped += REGEX_META.includes(ch) ? `\\${ch}` : ch;
  return escaped;
}
export const leadingIndent = (line: string): number => line.length - lstrip(line).length;
const isDict = (v: YamlFieldValue): boolean =>
  v instanceof Map || (v !== null && typeof v === "object" && !Array.isArray(v));
const dictEntries = (v: YamlFieldValue): [string, YamlFieldValue][] =>
  v instanceof Map
    ? [...(v as ReadonlyMap<string, YamlFieldValue>).entries()]
    : Object.entries(v as Record<string, YamlFieldValue>);

const has = (v: number): boolean =>
  Number.isFinite(v) &&
  !Object.is(v, -0) &&
  (Number.isSafeInteger(v) || (Math.abs(v) >= 1e-4 && Math.abs(v) < 1e16 && !Number.isInteger(v)));
/** Format finite JS numbers matching Python `str(v)`, deferring ambiguous edge cases. */
export const formatNumber = (v: number): string =>
  has(v) ? String(v) : deferNow("float formatting may differ from Python");

/** Port of Python `_update_top_updated`. */
export function updateTopUpdated(lines: readonly string[], nowIso: string): string[] {
  const next = [...lines];
  const upd = next.findIndex((line) => updatedLine.test(line));
  if (upd !== -1) {
    const line = next[upd] ?? "";
    next[upd] = `updated: ${displaySecond(nowIso)}${line.slice(stripComment(line).length)}`;
    return next;
  }
  const ver = next.findIndex((line) => versionLine.test(line));
  next.splice(ver === -1 ? 0 : ver + 1, 0, `updated: ${displaySecond(nowIso)}`);
  return next;
}

function sectionEnd(lines: readonly string[], start: number): number {
  let end = start + 1;
  while (end < lines.length) {
    const line = lines[end] ?? "";
    if (strip(line) !== "" && !line.startsWith(" ") && !line.startsWith("#")) break;
    end++;
  }
  return end;
}

/** Port of Python `_providers_span`. */
export function providersSpan(lines: readonly string[]): [number, number] | [null, null] {
  const pstart = lines.findIndex((line) => providersHeader.test(line));
  return pstart === -1 ? [null, null] : [pstart, sectionEnd(lines, pstart)];
}

/** Port of Python `_top_section_span`. */
export function topSectionSpan(
  lines: readonly string[],
  key: string,
): [number, number] | [null, null] {
  const e = escapeRegex(key);
  const pat = pythonRegex(String.raw`^${e}:\s*(?:#.*)?\Z|^${e}:\s*\[\s*\]\s*(?:#.*)?\Z`);
  const start = lines.findIndex((line) => pat.test(line));
  if (start === -1) return [null, null];
  let end = sectionEnd(lines, start);
  while (
    end > start + 1 &&
    (strip(lines[end - 1] ?? "") === "" || lines[end - 1]?.startsWith("#") === true)
  )
    end--;
  return [start, end];
}

/** Port of Python `_yaml_scalar`. */
export function yamlScalar(value: YamlScalarInput): string {
  if (value !== null && typeof (value as unknown) === "object")
    deferNow("non-scalar value in list or mapping");
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") return formatNumber(value);
  const text = value ?? "None";
  return RESERVED.has(text) || !plainScalar.test(text) ? `"${text.replaceAll('"', "'")}"` : text;
}

function formatDictList(ind: number, key: string, items: readonly YamlFieldValue[]): string[] {
  const pad = " ".repeat(ind);
  const out = [`${pad}${key}:`];
  for (const item of items) {
    let first = true;
    for (const [ik, iv] of dictEntries(item)) {
      if (iv === null || iv === undefined) continue;
      const prefix = `${pad}${first ? "  - " : "    "}${ik}:`;
      if (Array.isArray(iv) && iv.length > 0 && iv.every(isDict))
        out.push(prefix, ...formatDictList(ind + 4, ik, iv).slice(1));
      else {
        const val = Array.isArray(iv)
          ? `[${iv.map((x) => yamlScalar(x as YamlScalarInput)).join(", ")}]`
          : isDict(iv)
            ? `{${dictEntries(iv)
                .map(
                  ([dk, dv]) =>
                    `"${dk.replaceAll('"', "'")}": ${yamlScalar(dv as YamlScalarInput)}`,
                )
                .join(", ")}}`
            : yamlScalar(iv as YamlScalarInput);
        out.push(`${prefix} ${val}`);
      }
      first = false;
    }
  }
  return out;
}

function formatScalar(pad: string, key: string, v: YamlFieldValue): string {
  if (typeof v === "boolean") return `${pad}${key}: ${v ? "True" : "False"}`;
  if (typeof v === "number") return `${pad}${key}: ${formatNumber(v)}`;
  return `${pad}${key}: ${typeof v === "string" ? v : "None"}`;
}
/** Port of Python `_format_yaml_field`. */
export function formatYamlField(ind: number, key: string, value: YamlFieldValue): string[] {
  const pad = " ".repeat(ind);
  if (Array.isArray(value)) {
    if (value.length === 0) return [`${pad}${key}: []`];
    return value.every(isDict)
      ? formatDictList(ind, key, value)
      : [`${pad}${key}: [${value.map((x) => yamlScalar(x as YamlScalarInput)).join(", ")}]`];
  }
  if (isDict(value)) deferNow("non-list mapping field in edit_provider");
  return [formatScalar(pad, key, value)];
}

/** Port of the read prelude of Python `_assets_edit`. */
export function prepareAssetsLines(
  content: string | undefined,
  nowIso: string,
  opts?: AdmitAssetsOptions,
): string[] {
  if (content === undefined)
    return ["version: 1", `updated: ${displaySecond(nowIso)}`, "providers:"];
  admitAssetsText(content, opts);
  const lines = splitLines(content);
  if (lines.length === 0) lines.push("version: 1", `updated: ${displaySecond(nowIso)}`);
  if (!lines.some((line) => line.startsWith("providers:"))) lines.push("providers:");
  return lines;
}

/** Port of the write epilogue of Python `_assets_edit`; returns undefined when unchanged. */
export function finalizeAssetsText(
  original: readonly string[],
  next: readonly string[],
): string | undefined {
  if (original.length === next.length && original.every((line, i) => line === next[i]))
    return undefined;
  let body = next.join("\n");
  while (body.endsWith("\n")) body = body.slice(0, -1);
  return body + "\n";
}

function findProviderBlock(
  lines: string[],
  pstart: number,
  pend: number,
  pid: string,
  assets: YamlMap,
): [number, number, number] {
  const idPat = pythonRegex(String.raw`^\s*-\s+id:\s*${escapeRegex(pid)}\s*(?:#.*)?\Z`);
  let start = lines.findIndex((line, i) => i > pstart && i < pend && idPat.test(line));
  let nextPend = pend;
  if (start === -1) {
    const p = assets.get("providers");
    const target = casefold(pid);
    if (
      Array.isArray(p) &&
      p.some(
        (e) =>
          e instanceof Map &&
          typeof e.get("id") === "string" &&
          casefold(e.get("id") as string) === target,
      )
    )
      deferNow("providers layout error");
    let insertAt = nextPend;
    while (insertAt > pstart + 1 && strip(lines[insertAt - 1] ?? "") === "") insertAt--;
    lines.splice(insertAt, 0, `  - id: ${pid}`);
    start = insertAt;
    nextPend++;
  }
  const ind = leadingIndent(lines[start] ?? "") + 2;
  let end = start + 1;
  while (
    end < nextPend &&
    (strip(lines[end] ?? "") === "" || leadingIndent(lines[end] ?? "") >= ind)
  )
    end++;
  return [start, end, ind];
}

/** Port of Python `edit_provider` over an admitted document line array. */
export function editProviderLines(
  lines: readonly string[],
  pid: string,
  fields: ProviderFields,
  nowIso: string,
  clearKeys: readonly string[] = [],
  admitted?: YamlMap,
): string[] {
  let next =
    lines.length === 0
      ? ["version: 1", `updated: ${displaySecond(nowIso)}`, "providers:"]
      : [...lines];
  const assets = admitted ?? admitAssetsMapping(next.join("\n"));
  if (!next.some((line) => line.startsWith("providers:"))) next.push("providers:");
  const resolvedPid = resolvePoolId(assets, pid);
  next = updateTopUpdated(next, nowIso);
  const rows = assets.get("providers");
  if (Array.isArray(rows) && rows.length === 0) {
    const empty = next.findIndex((line) => emptyProviders.test(stripComment(line)));
    if (empty !== -1) {
      next[empty] = (next[empty] ?? "").replace(emptyList, "");
    }
  }
  const [pstart, pend] = providersSpan(next);
  if (pstart === null) deferNow("providers layout error");
  const [start, end, ind] = findProviderBlock(next, pstart, pend, resolvedPid, assets);
  const entries = dictEntries(fields);
  const drop = [...new Set<string>([...entries.map(([k]) => k), ...clearKeys])];
  const prefix = " ".repeat(ind);
  const keep: string[] = [];
  for (let i = start + 1; i < end;) {
    const line = next[i] ?? "";
    if (drop.some((key) => line.startsWith(`${prefix}${key}:`))) {
      i++;
      while (i < end && strip(next[i] ?? "") !== "" && leadingIndent(next[i] ?? "") > ind) i++;
      continue;
    }
    keep.push(line);
    i++;
  }
  const rendered = entries.flatMap(([k, v]) =>
    v !== null && v !== undefined ? formatYamlField(ind, k, v) : [],
  );
  next.splice(start + 1, end - (start + 1), ...rendered, ...keep);
  return next;
}
