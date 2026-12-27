import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import process from "node:process";

import { pythonRegex } from "../parity/regex.ts";
import { MAX_DISCOVERY_BYTES } from "./discovery-process.ts";

type HookInput = { search?: unknown; environmentId?: unknown };
type HookCapture = { name: unknown; input?: HookInput | undefined; response: unknown };

type NativeHookEvent = {
  toolCall?: {
    name?: unknown;
    args?:
      | (HookInput & {
          ServerName?: unknown;
          ToolName?: unknown;
          Arguments?: unknown;
        })
      | null;
  } | null;
  result?: unknown;
  conversationId?: unknown;
  stepIdx?: unknown;
  artifactDirectoryPath?: unknown;
  transcriptPath?: unknown;
};

function nativeHookCapture(event: NativeHookEvent): HookCapture | undefined {
  const call = event.toolCall;
  if (call === undefined || call === null) return undefined;
  const name = call.name;
  const input = call.args;
  if (name === "call_mcp_tool") {
    const args = call.args;
    if (
      typeof args?.ServerName !== "string" ||
      args.ServerName.trim() === "" ||
      args.ToolName !== "orchestrator_capabilities"
    )
      return undefined;
    const inner = args.Arguments;
    if (
      inner !== undefined &&
      (typeof inner !== "object" || inner === null || Array.isArray(inner))
    )
      return undefined;

    return { name: args.ToolName, input: inner, response: event.result };
  } else if (
    input !== undefined &&
    (typeof input !== "object" || input === null || Array.isArray(input))
  ) {
    return undefined;
  }
  return { name, input, response: event.result };
}

const TRUNCATED =
  "The tool's output was truncated due to being too long. You can find the full output in a file at file://";
const { O_DIRECTORY, O_NOFOLLOW, O_NONBLOCK, O_RDONLY } = constants;
const READ_FLAGS = O_RDONLY | O_NOFOLLOW | O_NONBLOCK;

function stepOutputDirectories(event: NativeHookEvent): string[] | undefined {
  const { conversationId, stepIdx, artifactDirectoryPath, transcriptPath } = event;
  if (
    typeof conversationId !== "string" ||
    !pythonRegex(String.raw`^[a-zA-Z0-9][a-zA-Z0-9_-]*\Z`).test(conversationId) ||
    typeof stepIdx !== "number" ||
    !Number.isSafeInteger(stepIdx) ||
    stepIdx < 0 ||
    typeof artifactDirectoryPath !== "string" ||
    !artifactDirectoryPath.startsWith("/") ||
    artifactDirectoryPath.length > 4096 ||
    artifactDirectoryPath.includes("\\") ||
    artifactDirectoryPath.includes("\0")
  )
    return undefined;

  const parts = artifactDirectoryPath.slice(1).split("/");
  const logs = artifactDirectoryPath + "/.system_generated/logs";
  if (
    parts.some((part) => part === "" || part === "." || part === "..") ||
    parts.at(-2) !== "brain" ||
    parts.at(-1) !== conversationId ||
    (transcriptPath !== logs + "/transcript.jsonl" &&
      transcriptPath !== logs + "/transcript_full.jsonl")
  )
    return undefined;
  return [...parts, ".system_generated", "steps", String(stepIdx)];
}

function readStepOutput(fd: number): string | undefined {
  const stat = fstatSync(fd);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_DISCOVERY_BYTES) return undefined;
  const buffer = Buffer.alloc(stat.size + 1);
  let used = 0;
  while (used < buffer.length) {
    const size = readSync(fd, buffer, used, buffer.length - used, null);
    if (size === 0)
      return new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, used));
    used += size;
  }
  return undefined;
}

function readTruncatedResult(event: NativeHookEvent): string | undefined {
  if (process.platform !== "linux") return undefined;
  const directories = stepOutputDirectories(event);
  if (directories === undefined) return undefined;
  let parent = openSync("/", READ_FLAGS | O_DIRECTORY);
  try {
    // Procfs lets Node open each child relative to the directory already opened.
    for (const directory of directories) {
      const next = openSync(
        `/proc/self/fd/${String(parent)}/${directory}`,
        READ_FLAGS | O_DIRECTORY,
      );
      closeSync(parent);
      parent = next;
    }
    const output = openSync(`/proc/self/fd/${String(parent)}/output.txt`, READ_FLAGS);
    try {
      return readStepOutput(output);
    } finally {
      closeSync(output);
    }
  } finally {
    closeSync(parent);
  }
}

function parseNativeResult(event: NativeHookEvent): unknown {
  try {
    if (typeof event.result !== "string") return undefined;
    const result = event.result.startsWith(TRUNCATED) ? readTruncatedResult(event) : event.result;
    if (result !== undefined) return JSON.parse(result);
  } catch {
    // An unusable result records the same fixed reason as a missing payload.
  }
  return undefined;
}

type HookEvent = {
  hook_event_name?: unknown;
  tool_name?: unknown;
  tool_input?: HookInput;
  tool_response?: unknown;
  hookEventName?: unknown;
  error?: unknown;
} & NativeHookEvent;

export function readHookCapture(text: string): HookCapture | undefined {
  const event = JSON.parse(text) as HookEvent;
  if (event.error !== undefined && event.error !== "") return undefined;
  const legacy = event.hook_event_name === "PostToolUse";
  const capture = legacy
    ? { name: event.tool_name, input: event.tool_input, response: event.tool_response }
    : event.hookEventName === "PostToolUse"
      ? nativeHookCapture(event)
      : undefined;
  if (
    typeof capture?.name === "string" &&
    pythonRegex(String.raw`^(?:mcp__.+__|mcp_[^_].*_)?orchestrator_capabilities\Z`).test(
      capture.name,
    )
  ) {
    const search = capture.input?.search;
    if (search !== undefined && (typeof search !== "string" || search.trim())) return undefined;
    const id = capture.input?.environmentId;
    if (!legacy && (id === undefined || validHookEnvironmentId(id)))
      return { ...capture, response: parseNativeResult(event) };
    return capture;
  }
  return undefined;
}

export function validHookEnvironmentId(id: unknown): id is string {
  return (
    typeof id === "string" &&
    !id.includes("..") &&
    pythonRegex(String.raw`^[a-z0-9][a-z0-9_.-]*$`, "i").test(id)
  );
}
