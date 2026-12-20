import { createHash } from "node:crypto";

import { pythonRegex } from "./parity/regex.ts";

// Includes C0, DEL, C1, BOM, and Unicode bidi formatting controls (ALM, LRM, RLM, LRE..RLO, LRI..PDI).
export const controlChars = pythonRegex(
  String.raw`[\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]`,
);
const whitespaceRun = pythonRegex(String.raw`\s+`);
const digitsRun = pythonRegex(String.raw`[0-9]+`);
const urlUserinfo = pythonRegex(String.raw`//[^/?#\s]*@`);
const urlQueryOrFragment = pythonRegex(String.raw`[?#]\S*?(?=[),;]*(?:\s|$))`);
const bearerToken = pythonRegex(String.raw`Bearer\s+\S+`, "i");
const standaloneBearer = pythonRegex(String.raw`\bBearer\b`, "i");
const secretToken = pythonRegex(
  String.raw`\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16})\b`,
);
const keyValueSecret = pythonRegex(
  String.raw`\b(?:api_key|apikey|token|password|secret)=[^\s,;]+`,
  "i",
);
const posixHomePath = pythonRegex(String.raw`(?<![A-Za-z]:)/(?:home|Users)/[^/\s]+`);
const windowsHomePath = pythonRegex(String.raw`[A-Za-z]:\\Users\\[^\\\s]+`);
const posixAbsolutePath = pythonRegex(String.raw`(?:^|[\s="',;(])/+\s*\S|:/(?!/)\s*\S|///\s*\S`);
const windowsDrivePath = pythonRegex(String.raw`\b[A-Za-z]:[\\/]`);
const windowsUncPath = pythonRegex(String.raw`\\\\[^\s\\]+\\[^\s\\]+`);
const posixUncPath = pythonRegex(String.raw`(?:^|[\s="',;(])//[^\s/\\]+[/\\][^\s/\\]+`);
const fileUrl = pythonRegex(String.raw`\bfile://`, "i");
const isoTimestamp = pythonRegex(
  String.raw`\A([0-9]{4})-([0-9]{2})-([0-9]{2})T([0-9]{2}):([0-9]{2}):([0-9]{2})(?:\.[0-9]+)?(?:Z|([+-])([0-9]{2}):([0-9]{2}))\Z`,
);

export type LifecycleReasonCategory =
  | "enoent"
  | "eacces"
  | "timeout"
  | "rate_limit"
  | "quota"
  | "auth"
  | "network"
  | "syntax"
  | "exit_error"
  | "cancelled"
  | "other";

const reasonCategoryRules: ReadonlyArray<[LifecycleReasonCategory, readonly string[]]> = [
  ["enoent", ["enoent", "no such file", "not found"]],
  ["eacces", ["eacces", "eperm", "permission denied", "access denied"]],
  ["timeout", ["etimedout", "timed out", "timeout", "deadline exceeded"]],
  ["rate_limit", ["rate limit", "rate_limit", "too many requests", "429"]],
  ["quota", ["quota", "usage limit", "insufficient_quota"]],
  ["auth", ["unauthorized", "forbidden", "invalid token", "401", "403", "auth"]],
  ["network", ["econnrefused", "econnreset", "enotfound", "network", "dns", "socket"]],
  ["syntax", ["syntaxerror", "syntax error", "unexpected token", "parse error"]],
  ["cancelled", ["cancelled", "canceled", "aborted", "sigint", "sigterm", "interrupted"]],
  ["exit_error", ["exit code", "exited with", "exit status", "command failed", "exit "]],
];

function replacePattern(value: string, pattern: RegExp, replacement: string): string {
  return value.split(pattern).join(replacement);
}

export function normalizeSignaturePart(value: string | null): string {
  if (value === null) return "";
  const lowered = replacePattern(value.toLowerCase(), whitespaceRun, " ").trim();
  return replacePattern(lowered, digitsRun, "#");
}

function classifyReasonCategory(lowered: string): LifecycleReasonCategory {
  for (const [category, needles] of reasonCategoryRules) {
    if (needles.some((needle) => lowered.includes(needle))) return category;
  }
  return "other";
}

export function classifyReason(raw: string | undefined): {
  category: LifecycleReasonCategory | null;
  hash: string | null;
} {
  if (raw === undefined) return { category: null, hash: null };
  const cleaned = replacePattern(replacePattern(raw, controlChars, " "), whitespaceRun, " ").trim();
  if (cleaned === "") return { category: null, hash: null };
  const lowered = cleaned.toLowerCase();
  const normalized = normalizeSignaturePart(cleaned);
  const hash = createHash("sha256").update(normalized, "utf8").digest("hex").slice(0, 16);
  return { category: classifyReasonCategory(lowered), hash };
}

export function asReasonCategory(value: unknown): LifecycleReasonCategory | undefined {
  if (
    value === "enoent" ||
    value === "eacces" ||
    value === "timeout" ||
    value === "rate_limit" ||
    value === "quota" ||
    value === "auth" ||
    value === "network" ||
    value === "syntax" ||
    value === "exit_error" ||
    value === "cancelled" ||
    value === "other"
  ) {
    return value;
  }
  return undefined;
}

export function isSensitiveIdentifier(value: string): boolean {
  return (
    standaloneBearer.test(value) ||
    bearerToken.test(value) ||
    secretToken.test(value) ||
    keyValueSecret.test(value) ||
    urlUserinfo.test(value) ||
    urlQueryOrFragment.test(value) ||
    posixHomePath.test(value) ||
    windowsHomePath.test(value) ||
    posixAbsolutePath.test(value) ||
    windowsDrivePath.test(value) ||
    windowsUncPath.test(value) ||
    posixUncPath.test(value) ||
    fileUrl.test(value)
  );
}

function redactIdentifierHash(value: string): string {
  const digest = createHash("sha256").update(value, "utf8").digest("hex").slice(0, 16);
  return `redacted:${digest}`;
}

export function normalizeSessionId(value: string): string {
  if (isSensitiveIdentifier(value)) return redactIdentifierHash(value);
  if (value.startsWith("redacted:") || value.startsWith("raw:")) return `raw:${value}`;
  return value;
}

export function isValidIsoTimestamp(value: string): boolean {
  const match = isoTimestamp.exec(value);
  if (match === null) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  if (hour > 23 || minute > 59 || second > 59) return false;
  const offHour = match[8] !== undefined ? Number(match[8]) : 0;
  const offMin = match[9] !== undefined ? Number(match[9]) : 0;
  if (offHour > 23 || offMin > 59) return false;
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day &&
    !Number.isNaN(Date.parse(value))
  );
}

export type LifecycleHarness = "claude" | "codex" | "generic";
export type LifecycleKind =
  | "session.start"
  | "session.stop"
  | "turn.stop"
  | "subagent.stop"
  | "context.compact"
  | "tool.failure"
  | "friction.observed";

export function asLifecycleHarness(value: unknown): LifecycleHarness | undefined {
  if (value === "claude" || value === "codex" || value === "generic") return value;
  return undefined;
}

export function asLifecycleKind(value: unknown): LifecycleKind | undefined {
  if (
    value === "session.start" ||
    value === "session.stop" ||
    value === "turn.stop" ||
    value === "subagent.stop" ||
    value === "context.compact" ||
    value === "tool.failure" ||
    value === "friction.observed"
  ) {
    return value;
  }
  return undefined;
}

export const eventKindMap = new Map<string, LifecycleKind>([
  ["sessionstart", "session.start"],
  ["session_start", "session.start"],
  ["session.start", "session.start"],
  ["stop", "turn.stop"],
  ["turn.stop", "turn.stop"],
  ["turn_stop", "turn.stop"],
  ["turn_aborted", "turn.stop"],
  ["agent-turn-complete", "turn.stop"],
  ["subagentstop", "subagent.stop"],
  ["subagent_stop", "subagent.stop"],
  ["subagent.stop", "subagent.stop"],
  ["sessionend", "session.stop"],
  ["session_end", "session.stop"],
  ["session.end", "session.stop"],
  ["session.stop", "session.stop"],
  ["precompact", "context.compact"],
  ["postcompact", "context.compact"],
  ["context_compacted", "context.compact"],
  ["context.compact", "context.compact"],
  ["posttoolusefailure", "tool.failure"],
  ["tool_call_failed", "tool.failure"],
  ["tool.failure", "tool.failure"],
  ["tool_failure", "tool.failure"],
  ["friction", "friction.observed"],
  ["friction_observed", "friction.observed"],
  ["friction.observed", "friction.observed"],
]);

const claudeKnownKeys = new Set([
  "hook_event_name",
  "session_id",
  "tool_name",
  "error",
  "reason",
  "trigger",
  "ts",
  "timestamp",
]);

const codexKnownKeys = new Set([
  "hook_event_name",
  "type",
  "event",
  "thread_id",
  "session_id",
  "model",
  "cwd",
  "transcript_path",
  "tool_name",
  "tool_input",
  "tool_response",
  "tool",
  "call_name",
  "message",
  "reason",
  "error",
  "trigger",
  "source",
  "stop_hook_active",
  "permission_mode",
  "ts",
  "timestamp",
]);

const genericKnownKeys = new Set([
  "event",
  "kind",
  "session_id",
  "session",
  "run_id",
  "tool",
  "reason",
  "message",
  "error",
  "ts",
  "timestamp",
]);

export const knownKeysByHarness: Record<LifecycleHarness, ReadonlySet<string>> = {
  claude: claudeKnownKeys,
  codex: codexKnownKeys,
  generic: genericKnownKeys,
};
