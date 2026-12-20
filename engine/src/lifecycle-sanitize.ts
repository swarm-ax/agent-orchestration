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
const posixHomePath = pythonRegex(String.raw`(?<![A-Za-z]:)/(?:home|Users)/[^/\s]+`);
const windowsHomePath = pythonRegex(String.raw`[A-Za-z]:\\Users\\[^\\\s]+`);
const posixAbsolutePath = pythonRegex(String.raw`(?:^|[\s="',;(])/+\s*\S|:/(?!/)\s*\S|///\s*\S`);
const windowsDrivePath = pythonRegex(String.raw`\b[A-Za-z]:[\\/]`);
const windowsUncPath = pythonRegex(String.raw`\\\\[^\s\\]+\\[^\s\\]+`);
const posixUncPath = pythonRegex(String.raw`(?:^|[\s="',;(])//[^\s/\\]+[/\\][^\s/\\]+`);
const fileUrl = pythonRegex(String.raw`\bfile://`, "i");
const singleQuotedFileUrl = pythonRegex(String.raw`'file://[^'\r\n]*'`, "i");
const doubleQuotedFileUrl = pythonRegex(String.raw`"file://[^"\r\n]*"`, "i");
const unquotedFileUrl = pythonRegex(String.raw`\bfile://[^\s'"<>),;]+`, "i");
const singleQuotedWinUnc = pythonRegex(String.raw`'\\\\[^'\r\n]*`);
const doubleQuotedWinUnc = pythonRegex(String.raw`"\\\\[^"\r\n]*`);
const unquotedWinUnc = pythonRegex(String.raw`\\\\[^\s\\'"<>),;]+(?:\\[^\s\\'"<>),;]*)+`);
const singleQuotedWinDrive = pythonRegex(String.raw`'[A-Za-z]:[\\/][^'\r\n]*`);
const doubleQuotedWinDrive = pythonRegex(String.raw`"[A-Za-z]:[\\/][^"\r\n]*`);
const unquotedWinDrive = pythonRegex(String.raw`\b[A-Za-z]:[\\/][^\s'"<>),;]*`);
const singleQuotedPosixPath = pythonRegex(String.raw`'/+[^'\r\n]*`);
const doubleQuotedPosixPath = pythonRegex(String.raw`"/+[^"\r\n]*`);
const unquotedPosixPath = pythonRegex(
  String.raw`(?:^|(?<=[\s=,;(]))/+(?:\s+[^\s/'"<>),;]+/[^\s'"<>),;]*|[^\s'"<>),;]+)|(?<=:)/(?!/)\S+|///\S+`,
);
const isoTimestamp = pythonRegex(
  String.raw`\A([0-9]{4})-([0-9]{2})-([0-9]{2})T([0-9]{2}):([0-9]{2}):([0-9]{2})(?:\.[0-9]+)?(?:Z|([+-])([0-9]{2}):([0-9]{2}))\Z`,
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
  const withoutSqFile = replacePattern(withoutWinHome, singleQuotedFileUrl, "'<path>'");
  const withoutDqFile = replacePattern(withoutSqFile, doubleQuotedFileUrl, '"<path>"');
  const withoutFile = replacePattern(withoutDqFile, unquotedFileUrl, "<path>");
  const withoutSqUnc = replacePattern(withoutFile, singleQuotedWinUnc, "'<path>'");
  const withoutDqUnc = replacePattern(withoutSqUnc, doubleQuotedWinUnc, '"<path>"');
  const withoutUnc = replacePattern(withoutDqUnc, unquotedWinUnc, "<path>");
  const withoutSqWin = replacePattern(withoutUnc, singleQuotedWinDrive, "'<path>'");
  const withoutDqWin = replacePattern(withoutSqWin, doubleQuotedWinDrive, '"<path>"');
  const withoutWin = replacePattern(withoutDqWin, unquotedWinDrive, "<path>");
  const withoutSqPosix = replacePattern(withoutWin, singleQuotedPosixPath, "'<path>'");
  const withoutDqPosix = replacePattern(withoutSqPosix, doubleQuotedPosixPath, '"<path>"');
  const withoutPosix = replacePattern(withoutDqPosix, unquotedPosixPath, "<path>");
  const collapsed = replacePattern(withoutPosix, whitespaceRun, " ").trim();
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
  ["stop", "session.stop"],
  ["subagentstop", "subagent.stop"],
  ["subagent_stop", "subagent.stop"],
  ["subagent.stop", "subagent.stop"],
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
