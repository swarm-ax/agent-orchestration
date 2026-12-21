import { readSync } from "node:fs";

import { record } from "./contracts.ts";
import { logLifecycleRow } from "./lifecycle-events-log.ts";
import {
  fallbackResult,
  isHooksEnabled,
  lifecycleSignature,
  MAX_ID_LEN,
  MAX_PAYLOAD_BYTES,
  normalizeTimestamp,
  parsePayload,
  receiveLifecycleHook,
  resolveSnapshotPath,
  validateIdentifier,
} from "./lifecycle-events.ts";
import type {
  FieldResult,
  LifecycleEvent,
  LifecycleHarness,
  LifecycleReceiveResult,
  ReceiveOptions,
} from "./lifecycle-events.ts";
import { projectLifecycle } from "./lifecycle-projection.ts";
import type { LifecycleProjection } from "./lifecycle-projection.ts";
import {
  asLifecycleHarness,
  asLifecycleKind,
  asReasonCategory,
  isSensitiveIdentifier,
} from "./lifecycle-sanitize.ts";
import type { LifecycleReasonCategory } from "./lifecycle-sanitize.ts";
import { pythonRegex } from "./parity/regex.ts";

const MAX_PROJECT_BYTES = 4 * 1024 * 1024;
const MAX_PROJECT_LINES = 10_000;
const STDIN_CHUNK_BYTES = 16_384;
const MAX_NORMALIZED_ID_LEN = MAX_ID_LEN + 16;
const signatureHexSuffix = pythonRegex(String.raw`\Alf1:[a-z.]+:[0-9a-f]{16}\Z`);
const reasonHashPattern = pythonRegex(String.raw`\A[0-9a-f]{16}\Z`);
const normalizedEventKeys = new Set([
  "schema",
  "kind",
  "harness",
  "session_id",
  "ts",
  "reason_category",
  "reason_hash",
  "tool",
  "signature",
  "ignored_fields",
]);

type ProjectInputMode = "raw" | "normalized";

type CliOptions = ReceiveOptions & {
  project: boolean;
  eventsPath?: string;
  inputMode?: ProjectInputMode | "invalid";
};

function validateNormalizedOptionals(candidate: Record<string, unknown>): FieldResult<{
  tool: string | null;
  ts: string | null;
  reasonCategory: LifecycleReasonCategory | null;
  reasonHash: string | null;
}> {
  let tool: string | null = null;
  if (candidate.tool !== null) {
    const toolId = validateIdentifier(candidate.tool, "tool");
    if (!toolId.ok) return toolId;
    if (isSensitiveIdentifier(toolId.value)) {
      return { ok: false, reason: "invalid tool: sensitive value rejected" };
    }
    tool = toolId.value;
  }
  let ts: string | null = null;
  if (candidate.ts !== null) {
    if (typeof candidate.ts !== "string") {
      return { ok: false, reason: "invalid timestamp: expected string" };
    }
    const tsResult = normalizeTimestamp(candidate.ts);
    if (!tsResult.ok) return tsResult;
    ts = tsResult.value;
  }
  let reasonCategory: LifecycleReasonCategory | null = null;
  if (candidate.reason_category !== null) {
    const parsedCategory = asReasonCategory(candidate.reason_category);
    if (parsedCategory === undefined) return { ok: false, reason: "invalid reason_category" };
    reasonCategory = parsedCategory;
  }
  let reasonHash: string | null = null;
  if (candidate.reason_hash !== null) {
    if (
      typeof candidate.reason_hash !== "string" ||
      !reasonHashPattern.test(candidate.reason_hash)
    ) {
      return { ok: false, reason: "invalid reason_hash" };
    }
    reasonHash = candidate.reason_hash;
  }
  if ((reasonCategory === null) !== (reasonHash === null)) {
    return { ok: false, reason: "invalid reason metadata pair" };
  }
  return { ok: true, value: { tool, ts, reasonCategory, reasonHash } };
}

function validateNormalizedEvent(candidate: unknown): FieldResult<LifecycleEvent> {
  if (!record(candidate)) return { ok: false, reason: "invalid normalized event" };
  for (const key of Object.keys(candidate)) {
    if (!normalizedEventKeys.has(key)) {
      return { ok: false, reason: "invalid normalized event: unexpected field" };
    }
  }
  if (candidate.schema !== 1) return { ok: false, reason: "invalid normalized schema" };
  const harness = asLifecycleHarness(candidate.harness);
  if (harness === undefined) return { ok: false, reason: "invalid normalized harness" };
  const kind = asLifecycleKind(candidate.kind);
  if (kind === undefined) return { ok: false, reason: "invalid normalized kind" };
  const sessionId = validateIdentifier(candidate.session_id, "session_id", MAX_NORMALIZED_ID_LEN);
  if (!sessionId.ok) return sessionId;
  if (isSensitiveIdentifier(sessionId.value)) {
    return { ok: false, reason: "invalid session_id: sensitive value rejected" };
  }
  const optionals = validateNormalizedOptionals(candidate);
  if (!optionals.ok) return optionals;
  const signature = candidate.signature;
  if (
    typeof signature !== "string" ||
    !signatureHexSuffix.test(signature) ||
    signature !==
      lifecycleSignature(
        kind,
        optionals.value.tool,
        optionals.value.reasonCategory,
        optionals.value.reasonHash,
      )
  ) {
    return { ok: false, reason: "invalid normalized signature" };
  }
  const ignoredFields = candidate.ignored_fields;
  if (
    typeof ignoredFields !== "number" ||
    !Number.isSafeInteger(ignoredFields) ||
    ignoredFields < 0
  ) {
    return { ok: false, reason: "invalid ignored_fields" };
  }
  return {
    ok: true,
    value: {
      schema: 1,
      kind,
      harness,
      session_id: sessionId.value,
      ts: optionals.value.ts,
      reason_category: optionals.value.reasonCategory,
      reason_hash: optionals.value.reasonHash,
      tool: optionals.value.tool,
      signature,
      ignored_fields: ignoredFields,
    },
  };
}

function parseNormalizedRow(rawLine: string): FieldResult<LifecycleEvent> {
  const parsed = parsePayload(rawLine);
  if (!parsed.ok) return parsed;
  const payload = parsed.value;
  if (
    Object.keys(payload).length === 5 &&
    payload.ok === true &&
    payload.status === "emitted" &&
    payload.fallback === false &&
    payload.fallback_mode === null &&
    Object.hasOwn(payload, "event")
  ) {
    return validateNormalizedEvent(payload.event);
  }
  return validateNormalizedEvent(payload);
}

function parseInputMode(value: string | undefined): ProjectInputMode | "invalid" {
  if (value === "raw" || value === "normalized") return value;
  return "invalid";
}

// An empty path operand is consumed but ignored, so the env var or the default applies.
const pathFlags = new Map<string, "snapshotPath" | "eventsPath">([
  ["--snapshot-path", "snapshotPath"],
  ["--events-path", "eventsPath"],
]);

function parseArgs(argv: readonly string[]): CliOptions {
  const options: CliOptions = { project: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === undefined) continue;
    if (arg === "--project") {
      options.project = true;
    } else if (arg === "--input") {
      const next = argv[index + 1];
      if (next === undefined || next.startsWith("--")) {
        options.inputMode = "invalid";
      } else {
        options.inputMode = parseInputMode(next);
        index += 1;
      }
    } else if (arg.startsWith("--input=")) {
      options.inputMode = parseInputMode(arg.slice("--input=".length));
    } else if (arg === "--harness") {
      const next = argv[index + 1];
      if (next !== undefined && !next.startsWith("--")) {
        if (next === "claude" || next === "codex" || next === "generic") {
          options.harness = next satisfies LifecycleHarness;
        }
        index += 1;
      }
    } else {
      const key = pathFlags.get(arg);
      const next = argv[index + 1];
      if (key !== undefined && next !== undefined && !next.startsWith("--")) {
        if (next !== "" && key === "eventsPath") options.eventsPath = next;
        else if (next !== "") options.snapshotPath = next;
        index += 1;
      }
    }
  }
  return options;
}

function projectInput(
  input: string,
  inputMode: ProjectInputMode,
  options: ReceiveOptions,
  env: NodeJS.ProcessEnv,
  snapshotPath: string,
): LifecycleReceiveResult | LifecycleProjection {
  if (Buffer.byteLength(input, "utf8") > MAX_PROJECT_BYTES) {
    return fallbackResult("fallback", "projection input exceeds size limit", snapshotPath);
  }
  const lines = input
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
  if (lines.length > MAX_PROJECT_LINES) {
    return fallbackResult("fallback", "projection input exceeds line limit", snapshotPath);
  }
  const events: LifecycleEvent[] = [];
  let droppedRows = 0;
  for (const line of lines) {
    if (inputMode === "normalized") {
      const parsed = parseNormalizedRow(line);
      if (parsed.ok) events.push(parsed.value);
      else droppedRows += 1;
    } else {
      const result = receiveLifecycleHook(line, env, options);
      if (result.ok) events.push(result.event);
      else droppedRows += 1;
    }
  }
  if (events.length === 0 && droppedRows > 0) {
    return fallbackResult(
      "fallback",
      `all projection rows invalid (${droppedRows} dropped)`,
      snapshotPath,
    );
  }
  return projectLifecycle(events, droppedRows);
}

// In --project mode, callers must explicitly choose --input raw (raw hook NDJSON) or
// --input normalized (receiver stdout envelopes or inner normalized LifecycleEvent NDJSON).
export function handleLifecycleCliInput(
  input: string,
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
): LifecycleReceiveResult | LifecycleProjection {
  const options = parseArgs(argv);
  const snapshotPath = resolveSnapshotPath(env, options.snapshotPath);
  if (!isHooksEnabled(env)) {
    return fallbackResult("disabled", "hooks disabled via AO_HOOKS=0", snapshotPath);
  }
  if (options.project) {
    if (options.inputMode !== "raw" && options.inputMode !== "normalized") {
      return fallbackResult("fallback", "projection requires --input raw|normalized", snapshotPath);
    }
    return projectInput(input, options.inputMode, options, env, snapshotPath);
  }
  return receiveLifecycleHook(input, env, options);
}

type StdinRead = { ok: true; text: string } | { ok: false; reason: string };

function readBoundedStdin(maxBytes: number): StdinRead {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  try {
    while (totalBytes <= maxBytes) {
      const remaining = maxBytes + 1 - totalBytes;
      const chunk = Buffer.allocUnsafe(Math.min(STDIN_CHUNK_BYTES, remaining));
      const read = readSync(0, chunk, 0, chunk.length, null);
      if (read === 0) break;
      totalBytes += read;
      if (totalBytes > maxBytes) {
        return { ok: false, reason: "payload exceeds size limit" };
      }
      chunks.push(read === chunk.length ? chunk : chunk.subarray(0, read));
    }
  } catch {
    return { ok: false, reason: "stdin read error" };
  }
  return { ok: true, text: Buffer.concat(chunks, totalBytes).toString("utf8") };
}

// `install` (dry-run diff unless --apply) and `supervise` load lazily, so the hook path pays no extra import.
async function runSubcommand(argv: readonly string[]): Promise<number | null> {
  if (argv[0] !== "install" && argv[0] !== "supervise") return null;
  const commands = await import("./lifecycle-commands.ts");
  if (argv[0] === "install") return commands.runInstallCli(argv.slice(1), process.env);
  return commands.runSupervisorCli(argv.slice(1));
}

// Receives one hook event (or projects with --project) and prints the result. An emitted
// single event is also appended as one row to the lifecycle events log; failures fail open.
export function runHookMain(argv: readonly string[]): void {
  const options = parseArgs(argv);
  const snapshotPath = resolveSnapshotPath(process.env, options.snapshotPath);
  let output: LifecycleReceiveResult | LifecycleProjection;
  if (!isHooksEnabled(process.env)) {
    output = fallbackResult("disabled", "hooks disabled via AO_HOOKS=0", snapshotPath);
  } else if (options.project && options.inputMode !== "raw" && options.inputMode !== "normalized") {
    output = fallbackResult("fallback", "projection requires --input raw|normalized", snapshotPath);
  } else {
    const maxBytes = options.project ? MAX_PROJECT_BYTES : MAX_PAYLOAD_BYTES;
    const stdin = readBoundedStdin(maxBytes);
    output = stdin.ok
      ? handleLifecycleCliInput(stdin.text, argv, process.env)
      : fallbackResult(
          "fallback",
          options.project && stdin.reason === "payload exceeds size limit"
            ? "projection input exceeds size limit"
            : stdin.reason,
          snapshotPath,
        );
  }
  process.stdout.write(JSON.stringify(output) + "\n");
  if (!options.project && "event" in output) logLifecycleRow(output.event, options.eventsPath);
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  void runSubcommand(argv).then((status) => {
    if (status === null) runHookMain(argv);
    else process.exitCode = status;
  });
}
