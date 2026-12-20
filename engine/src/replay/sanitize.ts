import { pythonRegex } from "../parity/regex.ts";

export const MAX_TRACE_BYTES = 1024 * 1024;
export const MAX_TRACE_LINES = 10000;

const fields: Record<string, string[]> = {
  "select-receipt": [
    "role",
    "complexity",
    "risk",
    "outcome",
    "provider",
    "model",
    "effort",
    "service_tier",
    "quota_multiplier",
    "action",
  ],
  "review-round": [
    "role",
    "outcome",
    "decision",
    "result",
    "findings",
    "severity",
    "provider",
    "model",
    "effort",
    "action",
  ],
  "land-check": ["outcome", "decision", "result", "action"],
  complete: ["outcome", "result", "action"],
  friction: ["category", "severity", "outcome", "action"],
  "dispatch-check": [
    "role",
    "complexity",
    "risk",
    "outcome",
    "decision",
    "result",
    "action",
    "provider",
    "model",
    "effort",
  ],
  decision: ["role", "complexity", "risk", "outcome", "decision", "result", "action"],
  "review-cap": ["role", "outcome", "decision", "result", "action", "provisional"],
};
const common = [
  "ts",
  "skill_version",
  "duration_ms",
  "calls",
  "bytes",
  "repo",
  "ref",
  "run_id",
  "cycle",
  "idempotency_key",
  "host_id",
];
const identifiers: Record<string, string> = {
  repo: "repo",
  ref: "ref",
  run_id: "run",
  cycle: "run",
  idempotency_key: "run",
  host_id: "host",
};
const enums = new Set([
  "low",
  "medium",
  "high",
  "critical",
  "none",
  "ok",
  "pass",
  "passed",
  "fail",
  "failed",
  "hold",
  "land",
  "proceed",
  "review",
  "approve",
  "approved",
  "reject",
  "rejected",
  "warn",
  "warning",
  "blocked",
  "complete",
  "completed",
  "success",
  "error",
  "implementation",
  "reviewer",
  "review",
  "research",
  "general",
  "minor",
  "major",
  "clean",
  "yes",
  "no",
  "continue",
  "stop",
  "retry",
  "allow",
  "deny",
  "manual",
  "auto",
  "standard",
  "priority",
  "default",
]);
function hasControl(value: string): boolean {
  return Array.from(value).some((char) => {
    const code = char.codePointAt(0) ?? 0;
    return code < 32 || (code >= 127 && code <= 159);
  });
}
type Maps = Map<string, Map<string, string>>;
function safeString(key: string, value: string): string | undefined {
  if (hasControl(value)) return undefined;
  if (key === "ts")
    return pythonRegex(
      String.raw`\A[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]+)?Z\Z`,
    ).test(value)
      ? value
      : undefined;
  if (["provider", "model", "effort", "skill_version"].includes(key)) {
    const valid = pythonRegex(String.raw`\A[A-Za-z0-9._:@-]+(?:/[A-Za-z0-9._:@-]+)*\Z`).test(value);
    return valid && value.split("/").every((part) => !part.startsWith(".")) ? value : undefined;
  }
  return enums.has(value) ? value : undefined;
}
function safeValue(key: string, value: unknown, maps: Maps): unknown {
  if (Object.hasOwn(identifiers, key)) {
    if (typeof value !== "string" || value === "" || hasControl(value)) return undefined;
    const prefix = identifiers[key] ?? "";
    const map = maps.get(prefix) ?? new Map<string, string>();
    maps.set(prefix, map);
    if (!map.has(value)) map.set(value, `${prefix}-${map.size + 1}`);
    return map.get(value);
  }
  if (
    typeof value === "number" &&
    Number.isFinite(value) &&
    ["duration_ms", "calls", "bytes", "findings", "quota_multiplier"].includes(key)
  )
    return value;
  if (typeof value === "boolean" && key === "provisional") return value;
  return typeof value === "string" ? safeString(key, value) : undefined;
}
function cleanRow(line: string, maps: Maps): string | undefined {
  let row: unknown;
  try {
    row = JSON.parse(line) as unknown;
  } catch {
    return undefined;
  }
  if (
    row === null ||
    typeof row !== "object" ||
    Array.isArray(row) ||
    !("event" in row) ||
    typeof row.event !== "string" ||
    !Object.hasOwn(fields, row.event)
  )
    return undefined;
  const source = row as Record<string, unknown>;
  const clean: Record<string, unknown> = { event: row.event };
  for (const key of [...common, ...(fields[row.event] ?? [])]) {
    const value = safeValue(key, source[key], maps);
    if (value !== undefined) clean[key] = value;
  }
  return JSON.stringify(clean);
}
export type SanitizeOptions = { maxBytes?: number; maxLines?: number; privateTerms?: string[] };
export function sanitizeTrace(
  input: string,
  options: SanitizeOptions = {},
): { jsonl: string; dropped_rows: number } {
  if (Buffer.byteLength(input) > (options.maxBytes ?? MAX_TRACE_BYTES))
    throw new Error("Trace byte limit exceeded");
  const lines = input.split("\n");
  if (lines.at(-1) === "") lines.pop();
  if (lines.length > (options.maxLines ?? MAX_TRACE_LINES))
    throw new Error("Trace line limit exceeded");
  const maps: Maps = new Map();
  let dropped_rows = 0;
  const output: string[] = [];
  for (const line of lines) {
    const clean = cleanRow(line, maps);
    if (clean === undefined) dropped_rows++;
    else output.push(clean);
  }
  const jsonl = output.length ? `${output.join("\n")}\n` : "";
  const matches = (options.privateTerms ?? []).filter(
    (term) => term !== "" && jsonl.toLowerCase().includes(term.toLowerCase()),
  ).length;
  if (matches) throw new Error(`Private terms matched: ${matches}`);
  return { jsonl, dropped_rows };
}
