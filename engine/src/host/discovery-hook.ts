import { pythonRegex } from "../parity/regex.ts";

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

    return { name: args.ToolName, input: inner, response: parseNativeResult(event.result) };
  } else if (
    input !== undefined &&
    (typeof input !== "object" || input === null || Array.isArray(input))
  ) {
    return undefined;
  }
  return { name, input, response: parseNativeResult(event.result) };
}

function parseNativeResult(result: unknown): unknown {
  try {
    if (typeof result === "string") return JSON.parse(result);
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
  const capture = extractHookCapture(event);
  if (
    typeof capture?.name === "string" &&
    pythonRegex(String.raw`^(?:mcp__.+__|mcp_[^_].*_)?orchestrator_capabilities\Z`).test(
      capture.name,
    )
  )
    return capture;
  return undefined;
}

function extractHookCapture(event: HookEvent): HookCapture | undefined {
  if (event.hook_event_name === "PostToolUse")
    return { name: event.tool_name, input: event.tool_input, response: event.tool_response };
  if (event.hookEventName === "PostToolUse") return nativeHookCapture(event);
  return undefined;
}

export function validHookEnvironmentId(id: unknown): id is string {
  return (
    typeof id === "string" &&
    !id.includes("..") &&
    pythonRegex(String.raw`^[a-z0-9][a-z0-9_.-]*$`, "i").test(id)
  );
}
