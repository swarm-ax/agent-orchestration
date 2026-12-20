import { createHash } from "node:crypto";

import { record } from "./contracts.ts";
import {
  classifyReason,
  controlChars,
  eventKindMap,
  isSensitiveIdentifier,
  isValidIsoTimestamp,
  knownKeysByHarness,
  normalizeSessionId,
  normalizeSignaturePart,
} from "./lifecycle-sanitize.ts";
import type {
  LifecycleHarness,
  LifecycleKind,
  LifecycleReasonCategory,
} from "./lifecycle-sanitize.ts";

export type { LifecycleHarness, LifecycleKind };

export type LifecycleEvent = {
  schema: 1;
  kind: LifecycleKind;
  harness: LifecycleHarness;
  session_id: string;
  ts: string | null;
  reason_category: LifecycleReasonCategory | null;
  reason_hash: string | null;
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

const DEFAULT_SNAPSHOT_PATH = "state/lifecycle-snapshot.json";
export const MAX_PAYLOAD_BYTES = 65_536;
export const MAX_ID_LEN = 128;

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

export function fallbackResult(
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

export function lifecycleSignature(
  kind: LifecycleKind,
  tool: string | null,
  reasonCategory: LifecycleReasonCategory | null,
  reasonHash: string | null,
): string {
  const normalized = [
    kind,
    normalizeSignaturePart(tool),
    reasonCategory ?? "",
    reasonHash ?? "",
  ].join("\n");
  const digest = createHash("sha256").update(normalized, "utf8").digest("hex").slice(0, 16);
  return `lf1:${kind}:${digest}`;
}

export type FieldResult<T> = { ok: true; value: T } | { ok: false; reason: string };

export function validateIdentifier(
  value: unknown,
  field: string,
  maxLen = MAX_ID_LEN,
): FieldResult<string> {
  if (typeof value !== "string") return { ok: false, reason: `invalid ${field}: expected string` };
  if (controlChars.test(value)) {
    return { ok: false, reason: `invalid ${field}: control character rejected` };
  }
  const trimmed = value.trim();
  if (trimmed === "") return { ok: false, reason: `invalid ${field}: empty` };
  if (trimmed.length > maxLen) return { ok: false, reason: `invalid ${field}: too long` };
  return { ok: true, value: trimmed };
}

function extractOptionalString(
  payload: Record<string, unknown>,
  keys: readonly string[],
  field: string,
): FieldResult<string | undefined> {
  let selected: string | undefined;
  for (const key of keys) {
    if (!Object.hasOwn(payload, key)) continue;
    const value = payload[key];
    if (value === undefined || value === null) continue;
    if (typeof value !== "string") {
      return { ok: false, reason: `invalid ${field}: expected string` };
    }
    selected ??= value;
  }
  return { ok: true, value: selected };
}

function detectHarness(
  payload: Record<string, unknown>,
  override?: LifecycleHarness,
): LifecycleHarness {
  if (override !== undefined) return override;
  if (typeof payload.type === "string" || typeof payload.thread_id === "string") return "codex";
  if (typeof payload.hook_event_name === "string") return "claude";
  return "generic";
}

export function parsePayload(raw: unknown): FieldResult<Record<string, unknown>> {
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

type RawFields = {
  eventName: unknown;
  sessionId: unknown;
  tool: string | undefined;
  reason: string | undefined;
  timestamp: string | undefined;
};

function extractRawFields(
  payload: Record<string, unknown>,
  harness: LifecycleHarness,
): FieldResult<RawFields> {
  const hasNativeEvent =
    Object.hasOwn(payload, "hook_event_name") &&
    payload.hook_event_name !== undefined &&
    payload.hook_event_name !== null;
  const keys =
    harness === "claude"
      ? {
          eventName: payload.hook_event_name,
          sessionId: payload.session_id,
          toolKeys: ["tool_name"],
          reasonKeys: ["error", "reason", "trigger"],
        }
      : harness === "codex"
        ? hasNativeEvent
          ? {
              eventName: payload.hook_event_name,
              sessionId: payload.session_id ?? payload.thread_id,
              toolKeys: ["tool_name", "call_name", "tool"],
              reasonKeys: ["error", "reason", "message", "trigger"],
            }
          : {
              eventName: payload.type ?? payload.event,
              sessionId: payload.thread_id ?? payload.session_id,
              toolKeys: ["call_name", "tool", "tool_name"],
              reasonKeys: ["message", "reason", "error", "trigger"],
            }
        : {
            eventName: payload.event ?? payload.kind,
            sessionId: payload.session_id ?? payload.session ?? payload.run_id,
            toolKeys: ["tool"],
            reasonKeys: ["reason", "message", "error"],
          };

  const tool = extractOptionalString(payload, keys.toolKeys, "tool");
  if (!tool.ok) return tool;
  const reason = extractOptionalString(payload, keys.reasonKeys, "reason");
  if (!reason.ok) return reason;
  const timestamp = extractOptionalString(payload, ["ts", "timestamp"], "timestamp");
  if (!timestamp.ok) return timestamp;

  return {
    ok: true,
    value: {
      eventName: keys.eventName,
      sessionId: keys.sessionId,
      tool: tool.value,
      reason: reason.value,
      timestamp: timestamp.value,
    },
  };
}

export function normalizeTimestamp(raw: string | undefined): FieldResult<string | null> {
  if (raw === undefined) return { ok: true, value: null };
  if (controlChars.test(raw)) {
    return { ok: false, reason: "invalid timestamp: control character rejected" };
  }
  const trimmed = raw.trim();
  if (!isValidIsoTimestamp(trimmed)) {
    return { ok: false, reason: "invalid timestamp: expected ISO-8601 instant" };
  }
  return { ok: true, value: trimmed };
}

export function receiveLifecycleHook(
  raw: unknown,
  env: NodeJS.ProcessEnv = process.env,
  options: ReceiveOptions = {},
): LifecycleReceiveResult {
  const snapshotPath = resolveSnapshotPath(env, options.snapshotPath);
  if (!isHooksEnabled(env)) {
    return fallbackResult("disabled", "hooks disabled via AO_HOOKS=0", snapshotPath);
  }
  const parsed = parsePayload(raw);
  if (!parsed.ok) return fallbackResult("fallback", parsed.reason, snapshotPath);

  const payload = parsed.value;
  const harness = detectHarness(payload, options.harness);
  const fieldsResult = extractRawFields(payload, harness);
  if (!fieldsResult.ok) return fallbackResult("fallback", fieldsResult.reason, snapshotPath);
  const fields = fieldsResult.value;

  const eventId = validateIdentifier(fields.eventName, "event");
  if (!eventId.ok) return fallbackResult("fallback", eventId.reason, snapshotPath);
  const kind = eventKindMap.get(eventId.value.toLowerCase());
  if (kind === undefined) return fallbackResult("fallback", "unknown event", snapshotPath);

  const rawSession = validateIdentifier(fields.sessionId, "session_id");
  if (!rawSession.ok) return fallbackResult("fallback", rawSession.reason, snapshotPath);
  const sessionId = normalizeSessionId(rawSession.value);

  let tool: string | null = null;
  if (fields.tool !== undefined) {
    const toolId = validateIdentifier(fields.tool, "tool");
    if (!toolId.ok) return fallbackResult("fallback", toolId.reason, snapshotPath);
    if (isSensitiveIdentifier(toolId.value)) {
      return fallbackResult("fallback", "invalid tool: sensitive value rejected", snapshotPath);
    }
    tool = toolId.value;
  }

  const ts = normalizeTimestamp(fields.timestamp);
  if (!ts.ok) return fallbackResult("fallback", ts.reason, snapshotPath);

  const reason = classifyReason(fields.reason);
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
      session_id: sessionId,
      ts: ts.value,
      reason_category: reason.category,
      reason_hash: reason.hash,
      tool,
      signature: lifecycleSignature(kind, tool, reason.category, reason.hash),
      ignored_fields: ignoredFields,
    },
    fallback: false,
    fallback_mode: null,
  };
}
