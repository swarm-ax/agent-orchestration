import { Buffer } from "node:buffer";
import { readSync } from "node:fs";

import { guard } from "./command.ts";

// `orch hook pre-tool-use`: the native entry for the PreToolUse command guard. It applies the
// same policy as pre-tool-use.mjs (the Node fallback): Bash and Monitor commands only,
// AO_CMD_GUARD=0 disables it (checked by the caller before this module loads), and
// AO_GITHUB_POLL=user-requested opts into polling. Exit 2 blocks; any other outcome allows.

const processMessage =
  "Shared host. Run pgrep -af <pattern>, verify ownership, then kill <literal PID you recorded>. Override with AO_CMD_GUARD=0 in the harness environment.";
const pollMessage =
  "Shared GitHub quota. Use the harness PR watch or run gh pr checks once when needed. For a user-requested poll, prepend export AO_GITHUB_POLL=user-requested;";
const chunkBytes = 65_536;

export type PreToolUseDecision = { status: 0 | 2; message: string };

function readStdin(): string {
  const chunks: Buffer[] = [];
  for (;;) {
    const chunk = Buffer.allocUnsafe(chunkBytes);
    const count = readSync(0, chunk, 0, chunk.length, null);
    if (count === 0) break;
    chunks.push(chunk.subarray(0, count));
  }
  return Buffer.concat(chunks).toString("utf8");
}

function field(value: unknown, key: string): unknown {
  return value !== null && typeof value === "object" && key in value
    ? (value as Record<string, unknown>)[key]
    : undefined;
}

export function decidePreToolUse(input: string, env: NodeJS.ProcessEnv): PreToolUseDecision {
  let event: unknown;
  try {
    event = JSON.parse(input);
  } catch {
    return { status: 0, message: "" };
  }
  const name = field(event, "tool_name");
  const command = field(field(event, "tool_input"), "command");
  if ((name !== "Bash" && name !== "Monitor") || typeof command !== "string") {
    return { status: 0, message: "" };
  }
  const result = guard(command, env.AO_GITHUB_POLL === "user-requested");
  if (result === "allow") return { status: 0, message: "" };
  return { status: 2, message: result === "process" ? processMessage : pollMessage };
}

// Fails open: a read error or an internal error allows the call.
export function runPreToolUse(env: NodeJS.ProcessEnv): number {
  try {
    const decision = decidePreToolUse(readStdin(), env);
    if (decision.status === 2) process.stderr.write(decision.message + "\n");
    return decision.status;
  } catch {
    return 0;
  }
}
