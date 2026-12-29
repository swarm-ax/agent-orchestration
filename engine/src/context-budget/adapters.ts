import { closeSync, fstatSync, openSync, readSync } from "node:fs";

export const DEFAULT_TAIL_BYTES = 65_536;

export type ContextProvider = "claude" | "codex" | "antigravity" | "env";

export type ContextMetrics = {
  readonly provider: ContextProvider;
  readonly source: "transcript" | "env";
  readonly contextTokens: number;
  readonly contextWindow?: number | undefined;
  readonly model?: string | undefined;
  readonly transcriptBytes?: number | undefined;
  readonly callsSinceRefresh?: number | undefined;
  readonly observedAt?: string | undefined;
};

export type TailReadOptions = {
  readonly tailBytes?: number | undefined;
  readonly callsSinceRefresh?: number | undefined;
};

type ParsedSample = {
  readonly contextTokens: number;
  readonly contextWindow?: number | undefined;
  readonly model?: string | undefined;
  readonly observedAt?: string | undefined;
};

type LineParser = (record: Record<string, unknown>) => ParsedSample | undefined;

type TailChunk = {
  readonly text: string;
  readonly totalBytes: number;
};

function isAsciiDigits(value: string): boolean {
  if (value.length === 0) return false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 48 || code > 57) return false;
  }
  return true;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asNonNegFinite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function asString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readTailChunk(filePath: string, tailBytes: number): TailChunk | undefined {
  const limit = Number.isInteger(tailBytes) && tailBytes > 0 ? tailBytes : DEFAULT_TAIL_BYTES;
  let fd: number | undefined;
  try {
    fd = openSync(filePath, "r");
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size <= 0) return undefined;
    const start = Math.max(0, stat.size - limit);
    const length = stat.size - start;
    const buffer = Buffer.allocUnsafe(length);
    const bytesRead = readSync(fd, buffer, 0, length, start);
    if (bytesRead <= 0) return undefined;
    const raw = buffer.toString("utf8", 0, bytesRead);
    if (start === 0) return { text: raw, totalBytes: stat.size };
    const newline = raw.indexOf("\n");
    return { text: newline >= 0 ? raw.slice(newline + 1) : "", totalBytes: stat.size };
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors on read-only transcript handles.
      }
    }
  }
}

function parseJsonLines(text: string): Record<string, unknown>[] {
  const records: Record<string, unknown>[] = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    try {
      const parsed = asRecord(JSON.parse(trimmed) as unknown);
      if (parsed !== undefined) records.push(parsed);
    } catch {
      // Skip malformed or truncated JSONL lines.
    }
  }
  return records;
}

function parseClaudeLine(record: Record<string, unknown>): ParsedSample | undefined {
  if (record.type !== "assistant") return undefined;
  const message = asRecord(record.message);
  const usage = asRecord(message?.usage);
  const input = asNonNegFinite(usage?.input_tokens);
  if (input === undefined) return undefined;
  const cacheCreation = asNonNegFinite(usage?.cache_creation_input_tokens) ?? 0;
  const cacheRead = asNonNegFinite(usage?.cache_read_input_tokens) ?? 0;
  return {
    contextTokens: input + cacheCreation + cacheRead,
    model: asString(message?.model),
    observedAt: asString(record.timestamp),
  };
}

function parseCodexLine(record: Record<string, unknown>): ParsedSample | undefined {
  const payload = asRecord(record.payload);
  if (record.type === "token_usage_record") {
    const usage = asRecord(payload?.usage);
    const input = asNonNegFinite(usage?.input_tokens);
    if (input === undefined) return undefined;
    // Codex input_tokens already includes cached_input_tokens.
    return {
      contextTokens: input,
      model: asString(payload?.model),
      observedAt: asString(record.timestamp),
    };
  }
  if (record.type === "event_msg" && payload?.type === "token_count") {
    const info = asRecord(payload.info);
    const last = asRecord(info?.last_token_usage);
    const input = asNonNegFinite(last?.input_tokens);
    if (input === undefined) return undefined;
    return {
      contextTokens: input,
      contextWindow: asNonNegFinite(info?.model_context_window),
      observedAt: asString(record.timestamp),
    };
  }
  return undefined;
}

function parseAntigravityLine(record: Record<string, unknown>): ParsedSample | undefined {
  if (record.type !== "PLANNER_RESPONSE") return undefined;
  const input = asNonNegFinite(record.input_tokens);
  if (input === undefined) return undefined;
  const cacheRead = asNonNegFinite(record.cache_read_tokens) ?? 0;
  return {
    contextTokens: input + cacheRead,
    model: asString(record.model),
    observedAt: asString(record.timestamp),
  };
}

function readTranscriptMetrics(
  provider: "claude" | "codex" | "antigravity",
  filePath: string,
  parser: LineParser,
  options?: TailReadOptions,
): ContextMetrics | undefined {
  const chunk = readTailChunk(filePath, options?.tailBytes ?? DEFAULT_TAIL_BYTES);
  if (chunk === undefined) return undefined;
  let latest: ParsedSample | undefined;
  let latestWindow: number | undefined;
  let latestModel: string | undefined;
  let callsInTail = 0;
  for (const record of parseJsonLines(chunk.text)) {
    const sample = parser(record);
    if (sample === undefined) continue;
    callsInTail += 1;
    latest = sample;
    if (sample.contextWindow !== undefined) latestWindow = sample.contextWindow;
    if (sample.model !== undefined) latestModel = sample.model;
  }
  if (latest === undefined) return undefined;
  const callsSinceRefresh =
    options?.callsSinceRefresh !== undefined &&
    Number.isFinite(options.callsSinceRefresh) &&
    options.callsSinceRefresh >= 0
      ? options.callsSinceRefresh
      : callsInTail;
  const model = latest.model ?? latestModel;
  const contextWindow = latest.contextWindow ?? latestWindow;
  return {
    provider,
    source: "transcript",
    contextTokens: latest.contextTokens,
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(model !== undefined ? { model } : {}),
    transcriptBytes: chunk.totalBytes,
    callsSinceRefresh,
    ...(latest.observedAt !== undefined ? { observedAt: latest.observedAt } : {}),
  };
}

export function readClaudeTranscriptMetrics(
  filePath: string,
  options?: TailReadOptions,
): ContextMetrics | undefined {
  return readTranscriptMetrics("claude", filePath, parseClaudeLine, options);
}

export function readCodexTranscriptMetrics(
  filePath: string,
  options?: TailReadOptions,
): ContextMetrics | undefined {
  return readTranscriptMetrics("codex", filePath, parseCodexLine, options);
}

export function readAntigravityTranscriptMetrics(
  filePath: string,
  options?: TailReadOptions,
): ContextMetrics | undefined {
  return readTranscriptMetrics("antigravity", filePath, parseAntigravityLine, options);
}

function parseIntEnv(raw: string | undefined, requirePositive: boolean): number | undefined {
  const trimmed = asString(raw);
  if (trimmed === undefined || !isAsciiDigits(trimmed)) return undefined;
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed)) return undefined;
  return requirePositive && parsed <= 0 ? undefined : parsed;
}

export function readEnvContextMetrics(
  env: Readonly<Record<string, string | undefined>>,
): ContextMetrics | undefined {
  const contextTokens = parseIntEnv(env.AO_CONTEXT_TOKENS, false);
  if (contextTokens === undefined) return undefined;
  const contextWindow = parseIntEnv(env.AO_CONTEXT_WINDOW, true);
  const model = asString(env.AO_CONTEXT_MODEL);
  return {
    provider: "env",
    source: "env",
    contextTokens,
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(model !== undefined ? { model } : {}),
  };
}
