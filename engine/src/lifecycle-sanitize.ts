import { createHash } from "node:crypto";

import { pythonRegex } from "./parity/regex.ts";

const MAX_TEXT_LEN = 256;

// Includes C0, DEL, C1, and Unicode bidi formatting controls (ALM, LRM, RLM, LRE..RLO, LRI..PDI).
export const controlChars = pythonRegex(
  String.raw`[\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]`,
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
const posixHomePath = pythonRegex(String.raw`/(?:home|Users)/[^/\s]+`);
const windowsHomePath = pythonRegex(String.raw`[A-Za-z]:\\Users\\[^\\\s]+`);
const posixRootPath = pythonRegex(String.raw`\A/(?:[^/\s]+/)*[^/\s]+\Z`);
const windowsDrivePath = pythonRegex(String.raw`[A-Za-z]:\\[^\s]+`);
const isoTimestamp = pythonRegex(
  String.raw`\A[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]+)?(?:Z|[+-][0-9]{2}:[0-9]{2})\Z`,
);

function replacePattern(value: string, pattern: RegExp, replacement: string): string {
  return value.split(pattern).join(replacement);
}

export function sanitizeText(value: string): string {
  const stripped = replacePattern(value, controlChars, " ");
  const withoutBearer = replacePattern(stripped, bearerToken, "Bearer [redacted]");
  const withoutSecrets = replacePattern(withoutBearer, secretToken, "[redacted]");
  const withoutKv = replacePattern(withoutSecrets, keyValueSecret, "[redacted]");
  const withoutQuery = replacePattern(withoutKv, urlQueryOrFragment, "");
  const withoutUserinfo = replacePattern(withoutQuery, urlUserinfo, "//");
  const withoutPosixHome = replacePattern(withoutUserinfo, posixHomePath, "<home>");
  const withoutWinHome = replacePattern(withoutPosixHome, windowsHomePath, "<home>");
  const collapsed = replacePattern(withoutWinHome, whitespaceRun, " ").trim();
  return collapsed.slice(0, MAX_TEXT_LEN);
}

export function normalizeSignaturePart(value: string | null): string {
  if (value === null) return "";
  const lowered = replacePattern(value.toLowerCase(), whitespaceRun, " ").trim();
  return replacePattern(lowered, digitsRun, "#");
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
    posixRootPath.test(value) ||
    windowsDrivePath.test(value)
  );
}

export function redactIdentifierHash(value: string): string {
  const digest = createHash("sha256").update(value, "utf8").digest("hex").slice(0, 16);
  return `redacted:${digest}`;
}

export function isValidIsoTimestamp(value: string): boolean {
  return isoTimestamp.test(value) && !Number.isNaN(Date.parse(value));
}

export type LifecycleHarness = "claude" | "codex" | "generic";
export type LifecycleKind =
  | "session.start"
  | "session.stop"
  | "context.compact"
  | "tool.failure"
  | "friction.observed";

export const eventKindMap = new Map<string, LifecycleKind>([
  ["sessionstart", "session.start"],
  ["session_start", "session.start"],
  ["session.start", "session.start"],
  ["stop", "session.stop"],
  ["subagentstop", "session.stop"],
  ["sessionend", "session.stop"],
  ["session_end", "session.stop"],
  ["session.stop", "session.stop"],
  ["turn_aborted", "session.stop"],
  ["agent-turn-complete", "session.stop"],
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
