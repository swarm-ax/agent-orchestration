import { closeSync, constants, fstatSync, openSync, readSync, statSync } from "node:fs";

export const DEFAULT_TAIL_BYTES = 64 * 1024;
const MAX_TAIL_BYTES = 256 * 1024;

export type ContextProvider = "claude" | "codex" | "antigravity" | "env";

export type ContextMetrics = {
  readonly provider: ContextProvider;
  readonly source: "transcript" | "env";
  readonly contextTokens?: number | undefined;
  readonly contextWindow?: number | undefined;
  readonly model?: string | undefined;
  readonly transcriptBytes?: number | undefined;
  readonly bytesSinceRefresh?: number | undefined;
  readonly callsSinceRefresh?: number | undefined;
  readonly observedAt?: string | undefined;
  readonly warning?: string | undefined;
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
  readonly callId?: string | undefined;
  readonly shape?: "record" | "event" | undefined;
};

type LineParser = (record: Record<string, unknown>) => ParsedSample | undefined;
const NO_SAMPLE_WARNING =
  "no parseable token sample in tail\naction: verify transcript format or pass AO_CONTEXT_TOKENS";

function isAsciiDigits(value: string): boolean {
  if (value.length === 0) return false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 48 || code > 57) return false;
  }
  return true;
}

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;
}
function asNonNegFinite(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined;
}
function asString(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined;
  const t = v.trim();
  return t.length > 0 ? t : undefined;
}

function readChunk(fd: number, start: number, end: number): Buffer | undefined {
  const bytes = Buffer.allocUnsafe(end - start);
  return readSync(fd, bytes, 0, bytes.length, start) === bytes.length ? bytes : undefined;
}

function isRefreshBoundary(record: Record<string, unknown>): boolean {
  if (record.isSidechain === true) return false;
  const type = record.type;
  return (
    type === "compact_boundary" ||
    type === "compacted" ||
    type === "context_refresh" ||
    type === "refresh" ||
    (type === "system" && record.subtype === "compact_boundary") ||
    (type === "event_msg" && asRecord(record.payload)?.type === "context_compacted")
  );
}

/** Drop the partial first line and keep only records in the newest known context epoch. */
function epochRecords(bytes: Buffer, start: number) {
  let epochStart = start === 0 ? 0 : undefined;
  let records: Record<string, unknown>[] = [];
  const firstNewline = bytes.indexOf(10);
  if (start > 0 && firstNewline === -1) return { records, epochStart };
  for (let offset = start === 0 ? 0 : firstNewline + 1; offset < bytes.length;) {
    const newline = bytes.indexOf(10, offset);
    const end = newline < 0 ? bytes.length : newline;
    const line = bytes.toString("utf8", offset, end).trim();
    offset = newline < 0 ? end : end + 1;
    if (line === "") continue;
    try {
      const record = asRecord(JSON.parse(line) as unknown);
      if (record === undefined) continue;
      if (isRefreshBoundary(record)) {
        records = [];
        epochStart = start + offset;
      } else records.push(record);
    } catch {
      // Ignore malformed or incomplete JSONL records.
    }
  }
  return { records, epochStart };
}

function readTranscriptEpoch(file: string, tailBytes: number | undefined) {
  const explicitLimit = tailBytes !== undefined && Number.isInteger(tailBytes) && tailBytes > 0;
  const limit = explicitLimit ? Math.min(tailBytes, MAX_TAIL_BYTES) : DEFAULT_TAIL_BYTES;
  let fd: number | undefined;
  try {
    if (!statSync(file).isFile()) return undefined;
    fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    const size = stat.size;
    if (!stat.isFile() || size <= 0) return undefined;
    const start = Math.max(0, size - limit);
    const initial = readChunk(fd, start, size);
    if (initial === undefined) return undefined;
    const epoch = epochRecords(initial, start);
    if (epoch.epochStart !== undefined || explicitLimit) return { ...epoch, size };
    const extendedStart = Math.max(0, size - MAX_TAIL_BYTES);
    const prefix = readChunk(fd, extendedStart, start);
    const extended =
      prefix === undefined ? epoch : epochRecords(Buffer.concat([prefix, initial]), extendedStart);
    return { ...extended, size };
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // A close failure cannot invalidate a read-only observation.
      }
    }
  }
}

function parseClaudeLine(record: Record<string, unknown>): ParsedSample | undefined {
  if (record.type !== "assistant" || record.isSidechain === true) return undefined;
  const message = asRecord(record.message);
  if (message?.model === "<synthetic>") return undefined;
  const usage = asRecord(message?.usage);
  const input = asNonNegFinite(usage?.input_tokens);
  if (input === undefined) return undefined;
  const cacheCreation = asNonNegFinite(usage?.cache_creation_input_tokens) ?? 0;
  const cacheRead = asNonNegFinite(usage?.cache_read_input_tokens) ?? 0;
  return {
    contextTokens: input + cacheCreation + cacheRead,
    model: asString(message?.model),
    observedAt: asString(record.timestamp),
    callId: asString(record.requestId) ?? asString(message?.id),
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
      shape: "record",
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
      shape: "event",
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

function summarizeSamples(records: readonly Record<string, unknown>[], parser: LineParser) {
  let latest: ParsedSample | undefined;
  let latestWindow: number | undefined;
  let latestModel: string | undefined;
  const seenCalls = new Set<string>();
  let totalCalls = 0;
  let recordCalls = 0;
  let eventCalls = 0;
  for (const record of records) {
    const sample = parser(record);
    if (sample === undefined) continue;
    latest = sample;
    latestWindow = sample.contextWindow ?? latestWindow;
    latestModel = sample.model ?? latestModel;
    if (sample.shape === "record") recordCalls += 1;
    else if (sample.shape === "event") eventCalls += 1;
    else if (sample.callId === undefined) totalCalls += 1;
    else if (!seenCalls.has(sample.callId)) {
      seenCalls.add(sample.callId);
      totalCalls += 1;
    }
  }
  return {
    latest,
    contextWindow: latest?.contextWindow ?? latestWindow,
    model: latest?.model ?? latestModel,
    counted: recordCalls > 0 ? recordCalls : eventCalls > 0 ? eventCalls : totalCalls,
  };
}

function readTranscriptMetrics(
  provider: "claude" | "codex" | "antigravity",
  filePath: string,
  parser: LineParser,
  options?: TailReadOptions,
): ContextMetrics | undefined {
  const epoch = readTranscriptEpoch(filePath, options?.tailBytes);
  if (epoch === undefined) return undefined;
  const summary = summarizeSamples(epoch.records, parser);
  const callsSinceRefresh =
    asNonNegFinite(options?.callsSinceRefresh) ??
    (epoch.epochStart === undefined ? undefined : summary.counted);
  return {
    provider,
    source: "transcript",
    transcriptBytes: epoch.size,
    ...(epoch.epochStart === undefined ? {} : { bytesSinceRefresh: epoch.size - epoch.epochStart }),
    ...(summary.latest !== undefined
      ? { contextTokens: summary.latest.contextTokens }
      : { warning: NO_SAMPLE_WARNING }),
    ...(summary.contextWindow !== undefined ? { contextWindow: summary.contextWindow } : {}),
    ...(summary.model !== undefined ? { model: summary.model } : {}),
    ...(callsSinceRefresh !== undefined ? { callsSinceRefresh } : {}),
    ...(summary.latest?.observedAt !== undefined ? { observedAt: summary.latest.observedAt } : {}),
  };
}

export const readClaudeTranscriptMetrics = (
  filePath: string,
  options?: TailReadOptions,
): ContextMetrics | undefined =>
  readTranscriptMetrics("claude", filePath, parseClaudeLine, options);
export const readCodexTranscriptMetrics = (
  filePath: string,
  options?: TailReadOptions,
): ContextMetrics | undefined => readTranscriptMetrics("codex", filePath, parseCodexLine, options);
export const readAntigravityTranscriptMetrics = (
  filePath: string,
  options?: TailReadOptions,
): ContextMetrics | undefined =>
  readTranscriptMetrics("antigravity", filePath, parseAntigravityLine, options);

function parseIntEnv(raw: string | undefined, requirePositive: boolean): number | undefined {
  const trimmed = asString(raw);
  if (trimmed === undefined || !isAsciiDigits(trimmed)) return undefined;
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed)) return undefined;
  return requirePositive && parsed <= 0 ? undefined : parsed;
}

/** Reads env context metrics; pass the real provider to `evaluateContextBudget` when known. */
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
