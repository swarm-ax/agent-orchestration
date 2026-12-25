// Byte-faithful port of `_write_approval_lists` from orch_assets_edit.py (K2b, #618).
import { splitFlow, splitKey, strip, stripComment, unquoteKey } from "../../core/yaml.ts";
import { deferNow } from "../shared/result.ts";
import { admitAssetsText } from "./admit.ts";
import { formatNumber, leadingIndent } from "./provider-edit.ts";

const escapeStr = (text: string): string => {
  if (!text.isWellFormed()) deferNow("lone surrogate in json output");
  return JSON.stringify(text);
};

/** Exact match for Python `json.dumps(value, ensure_ascii=False)`. */
export function pyJsonDumps(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") return formatNumber(value);
  if (typeof value === "string") return escapeStr(value);
  if (Array.isArray(value)) return `[${value.map((item) => pyJsonDumps(item)).join(", ")}]`;
  if (typeof value === "object") {
    const entries =
      value instanceof Map
        ? [...(value as ReadonlyMap<string, unknown>).entries()].map(
            ([k, v]) => [String(k), v] as const,
          )
        : Object.entries(value as Record<string, unknown>);
    return `{${entries.map(([k, v]) => `${escapeStr(k)}: ${pyJsonDumps(v)}`).join(", ")}}`;
  }
  return deferNow("unsupported JSON value");
}

function replaceInline(
  line: string,
  inline: string,
  map: ReadonlyMap<string, readonly unknown[]>,
): string {
  const trimmed = strip(inline);
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}"))
    deferNow("unsupported inline preferences");
  const fields = splitFlow(trimmed.slice(1, -1)).map((part) => {
    const [key] = splitKey(part);
    const updated = map.get(unquoteKey(key));
    return updated !== undefined ? `${key}: ${pyJsonDumps(updated)}` : part;
  });
  return `preferences: {${fields.join(",")}}${line.slice(stripComment(line).length)}`;
}

function fieldSpan(
  lines: readonly string[],
  child: number,
  indent: number,
  key: string,
): [number, number] {
  const field = lines.findIndex(
    (l, i) =>
      i >= child && unquoteKey(splitKey(stripComment(l))[0]) === key && leadingIndent(l) === indent,
  );
  if (field === -1) deferNow(`missing preferences field ${key}`);
  let end = field + 1;
  const dash = `${" ".repeat(indent)}- `;
  for (let i = field + 1; i < lines.length; i++) {
    const code = stripComment(lines[i] ?? "");
    if (strip(code) === "") continue;
    if (leadingIndent(code) <= indent && !code.startsWith(dash)) break;
    end = i + 1;
  }
  return [field, end];
}

/** Port of Python `_write_approval_lists`. */
export function writeApprovalLists(
  lines: readonly string[],
  updates: ReadonlyMap<string, readonly unknown[]> | Readonly<Record<string, readonly unknown[]>>,
): string[] {
  admitAssetsText(lines.join("\n"));
  const next = [...lines];
  const entries: [string, readonly unknown[]][] =
    updates instanceof Map
      ? [...(updates as ReadonlyMap<string, readonly unknown[]>).entries()]
      : Object.entries(updates as Readonly<Record<string, readonly unknown[]>>);
  const start = next.findIndex(
    (l) =>
      l !== "" &&
      strip(l[0] ?? "") !== "" &&
      unquoteKey(splitKey(stripComment(l))[0]) === "preferences",
  );
  if (start === -1) deferNow("missing preferences section");
  const prefLine = next[start] ?? "";
  const [, inline] = splitKey(stripComment(prefLine));
  if (strip(inline) !== "") {
    next[start] = replaceInline(prefLine, inline, new Map(entries));
    return next;
  }
  const child = next.findIndex((l, i) => i > start && strip(stripComment(l)) !== "");
  if (child === -1) deferNow("empty preferences section");
  const indent = leadingIndent(next[child] ?? "");
  for (const [key, values] of entries) {
    const [field, end] = fieldSpan(next, child, indent, key);
    const label = `${" ".repeat(indent)}${key}`;
    const original = next[field] ?? "";
    const comment = original.slice(stripComment(original).length);
    const out =
      values.length > 0
        ? [
            `${label}:${comment}`,
            ...values.map((v) => `${" ".repeat(indent + 2)}- ${pyJsonDumps(v)}`),
          ]
        : [`${label}: []${comment}`];
    next.splice(field, end - field, ...out);
  }
  return next;
}
