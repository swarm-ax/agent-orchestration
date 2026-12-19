import { createHash } from "node:crypto";

import { record } from "./contracts.ts";
import { pythonRegex } from "./parity/regex.ts";

export type LifecycleHarness = "claude" | "codex" | "generic";
export type LifecycleKind =
  | "session.start"
  | "session.stop"
  | "context.compact"
  | "tool.failure"
  | "friction.observed";

export type LifecycleEvent = {
  schema: 1;
  kind: LifecycleKind;
  harness: LifecycleHarness;
  session_id: string;
  ts: string | null;
  reason: string | null;
  tool: string | null;
  signature: string;
  ignored_fields: number;
};

export type LifecycleReceiveResult =
  | {
      ok: true;
      status: "emitted";
      event: LifecycleEvent;
      fallback: false;
      fallback_mode: null;
    }
  | {
      ok: false;
      status: "disabled" | "fallback";
      reason: string;
      fallback: true;
      fallback_mode: "snapshot";
      fallback_path: string;
    };

export type ReceiveOptions = {
  harness?: LifecycleHarness;
  snapshotPath?: string;
};

export const DEFAULT_SNAPSHOT_PATH = "state/lifecycle-snapshot.json";
export const MAX_PAYLOAD_BYTES = 65_536;

const MAX_ID_LEN = 128;
const MAX_TEXT_LEN = 256;

const controlChars = pythonRegex(String.raw`[\x00-\x1f\x7f-\x9f]`);
const whitespaceRun = pythonRegex(String.raw`\s+`);
const digitsRun = pythonRegex(String.raw`[0-9]+`);
const urlUserinfo = pythonRegex(String.raw`//[^/?#\s]*@`);
const urlQueryOrFragment = pythonRegex(String.raw`[?#]\S*?(?=[),;]*(?:\s|$))`);
const bearerToken = pythonRegex(String.raw`Bearer\s+[A-Za-z0-9._~+/=-]+`, "i");
const secretToken = pythonRegex(
  String.raw`\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16})\b`,
);
const keyValueSecret = pythonRegex(
  String.raw`\b(?:api_key|apikey|token|password|secret)=[^\s,;]+`,
  "i",
);
const posixHomePath = pythonRegex(String.raw`/(?:home|Users)/[^/\s]+`);
const windowsHomePath = pythonRegex(String.raw`[A-Za-z]:\\Users\\[^\\\s]+`);
const isoTimestamp = pythonRegex(
  String.raw`\A[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]+)?(?:Z|[+-][0-9]{2}:[0-9]{2})\Z`,
);

const eventKindMap = new Map<string, LifecycleKind>([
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
  "type",
  "event",
  "thread_id",
  "session_id",
  "tool",
  "call_name",
  "message",
  "reason",
  "error",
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

const knownKeysByHarness: Record<LifecycleHarness, ReadonlySet<string>> = {
  claude: claudeKnownKeys,
  codex: codexKnownKeys,
  generic: genericKnownKeys,
};

export function isHooksEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.AO_HOOKS !== "0";
}

export function resolveSnapshotPath(
  env: NodeJS.ProcessEnv = process.env,
  override?: string,
): string {
  if (override !== undefined && override.trim() !== "") return override.trim();
  const fromEnv = env.AO_LIFECYCLE_SNAPSHOT_PATH;
  if (fromEnv !== undefined && fromEnv.trim() !== "") return fromEnv.trim();
  return DEFAULT_SNAPSHOT_PATH;
}

function fallback(
  status: "disabled" | "fallback",
  reason: string,
  snapshotPath: string,
): LifecycleReceiveResult {
  return {
    ok: false,
    status,
    reason,
    fallback: true,
    fallback_mode: "snapshot",
    fallback_path: snapshotPath,
  };
}

function replacePattern(value: string, pattern: RegExp, replacement: string): string {
  return value.split(pattern).join(replacement);
}

function sanitizeText(value: string): string {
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

function normalizeSignaturePart(value: string | null): string {
  if (value === null) return "";
  const lowered = replacePattern(value.toLowerCase(), whitespaceRun, " ").trim();
  return replacePattern(lowered, digitsRun, "#");
}

export function lifecycleSignature(
  kind: LifecycleKind,
  tool: string | null,
  reason: string | null,
): string {
  const normalized = [kind, normalizeSignaturePart(tool), normalizeSignaturePart(reason)].join(
    "\n",
  );
  const digest = createHash("sha256").update(normalized, "utf8").digest("hex").slice(0, 16);
  return `lf1:${kind}:${digest}`;
}

function validateIdentifier(
  value: unknown,
  field: string,
): { ok: true; value: string } | { ok: false; reason: string } {
  if (typeof value !== "string") return { ok: false, reason: `invalid ${field}: expected string` };
  if (controlChars.test(value)) {
    return { ok: false, reason: `invalid ${field}: control character rejected` };
  }
  const trimmed = value.trim();
  if (trimmed === "") return { ok: false, reason: `invalid ${field}: empty` };
  if (trimmed.length > MAX_ID_LEN) return { ok: false, reason: `invalid ${field}: too long` };
  return { ok: true, value: trimmed };
}

function firstString(
  payload: Record<string, unknown>,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const value = payload[key];
    if (typeof value === "string") return value;
  }
  return undefined;
}

function detectHarness(
  payload: Record<string, unknown>,
  override?: LifecycleHarness,
): LifecycleHarness {
  if (override !== undefined) return override;
  if (typeof payload.hook_event_name === "string") return "claude";
  if (typeof payload.type === "string" || typeof payload.thread_id === "string") return "codex";
  return "generic";
}

function parsePayload(
  raw: unknown,
): { ok: true; value: Record<string, unknown> } | { ok: false; reason: string } {
  if (typeof raw === "string") {
    if (Buffer.byteLength(raw, "utf8") > MAX_PAYLOAD_BYTES) {
      return { ok: false, reason: "payload exceeds size limit" };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { ok: false, reason: "malformed JSON payload" };
    }
    if (!record(parsed)) return { ok: false, reason: "payload must be a JSON object" };
    return { ok: true, value: parsed };
  }
  if (!record(raw)) return { ok: false, reason: "payload must be an object" };
  return { ok: true, value: raw };
}

function extractRawFields(
  payload: Record<string, unknown>,
  harness: LifecycleHarness,
): {
  eventName: unknown;
  sessionId: unknown;
  tool: string | undefined;
  reason: string | undefined;
} {
  if (harness === "claude") {
    return {
      eventName: payload.hook_event_name,
      sessionId: payload.session_id,
      tool: firstString(payload, ["tool_name"]),
      reason: firstString(payload, ["error", "reason", "trigger"]),
    };
  }
  if (harness === "codex") {
    return {
      eventName: payload.type ?? payload.event,
      sessionId: payload.thread_id ?? payload.session_id,
      tool: firstString(payload, ["call_name", "tool"]),
      reason: firstString(payload, ["message", "reason", "error"]),
    };
  }
  return {
    eventName: payload.event ?? payload.kind,
    sessionId: payload.session_id ?? payload.session ?? payload.run_id,
    tool: firstString(payload, ["tool"]),
    reason: firstString(payload, ["reason", "message", "error"]),
  };
}

function normalizeTimestamp(payload: Record<string, unknown>): string | null {
  const raw = firstString(payload, ["ts", "timestamp"]);
  if (raw === undefined || controlChars.test(raw)) return null;
  const trimmed = raw.trim();
  return isoTimestamp.test(trimmed) ? trimmed : null;
}

export function receiveLifecycleHook(
  raw: unknown,
  env: NodeJS.ProcessEnv = process.env,
  options: ReceiveOptions = {},
): LifecycleReceiveResult {
  const snapshotPath = resolveSnapshotPath(env, options.snapshotPath);
  if (!isHooksEnabled(env)) {
    return fallback("disabled", "hooks disabled via AO_HOOKS=0", snapshotPath);
  }
  const parsed = parsePayload(raw);
  if (!parsed.ok) return fallback("fallback", parsed.reason, snapshotPath);

  const payload = parsed.value;
  const harness = detectHarness(payload, options.harness);
  const fields = extractRawFields(payload, harness);

  const eventId = validateIdentifier(fields.eventName, "event");
  if (!eventId.ok) return fallback("fallback", eventId.reason, snapshotPath);

  const kind = eventKindMap.get(eventId.value.toLowerCase());
  if (kind === undefined)
    return fallback("fallback", `unknown event: ${eventId.value}`, snapshotPath);

  const sessionId = validateIdentifier(fields.sessionId, "session_id");
  if (!sessionId.ok) return fallback("fallback", sessionId.reason, snapshotPath);

  let tool: string | null = null;
  if (fields.tool !== undefined) {
    const toolId = validateIdentifier(fields.tool, "tool");
    if (!toolId.ok) return fallback("fallback", toolId.reason, snapshotPath);
    tool = toolId.value;
  }

  const reason = fields.reason !== undefined ? sanitizeText(fields.reason) || null : null;
  const known = knownKeysByHarness[harness];
  let ignoredFields = 0;
  for (const key of Object.keys(payload)) {
    if (!known.has(key)) ignoredFields += 1;
  }

  return {
    ok: true,
    status: "emitted",
    event: {
      schema: 1,
      kind,
      harness,
      session_id: sessionId.value,
      ts: normalizeTimestamp(payload),
      reason,
      tool,
      signature: lifecycleSignature(kind, tool, reason),
      ignored_fields: ignoredFields,
    },
    fallback: false,
    fallback_mode: null,
  };
}
