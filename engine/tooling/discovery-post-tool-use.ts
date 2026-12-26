import { spawnSync } from "node:child_process";
import process from "node:process";

const LIMIT = 1024 * 1024;
const ENV_KEYS =
  "PATH HOME XDG_CONFIG_HOME XDG_CACHE_HOME XDG_STATE_HOME TMPDIR " +
  "AO_ENGINE AO_NATIVE AO_DISCOVERY_FILE AGENT_ORCHESTRATION_ASSETS " +
  "AGENT_ORCHESTRATION_HARNESS T3CODE_THREAD_ID T3_ENVIRONMENT_ID CODEX_THREAD_ID CLAUDECODE";

function object(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : undefined;
}

async function capture(launcher: string): Promise<void> {
  const chunks: Buffer[] = [];
  const deadline = setTimeout(() => process.stdin.destroy(), 2_000);
  let size = 0;
  try {
    for await (const chunk of process.stdin) {
      if (!Buffer.isBuffer(chunk)) return;
      size += chunk.length;
      if (size > LIMIT) return;
      chunks.push(chunk);
    }
    const event = object(JSON.parse(Buffer.concat(chunks).toString("utf8")));
    if (
      event?.hook_event_name !== "PostToolUse" ||
      typeof event.tool_name !== "string" ||
      !/^(?:mcp__.+__)?orchestrator_capabilities$/u.test(event.tool_name) ||
      !Object.hasOwn(event, "tool_response")
    )
      return;
    const input = object(event.tool_input);
    if (typeof input?.search === "string" && input.search.trim() !== "") return;
    const id = input?.environmentId;
    if (id !== undefined && (typeof id !== "string" || !/^[a-z0-9][a-z0-9_.-]*$/iu.test(id)))
      return;
    const scope = id === undefined ? [] : ["--environment-id", id];
    const env = Object.fromEntries(ENV_KEYS.split(" ").map((key) => [key, process.env[key]]));
    spawnSync("sh", [launcher, "discover", "--from", "-", "--source", "hook", ...scope], {
      input: JSON.stringify(event.tool_response),
      stdio: ["pipe", "ignore", "ignore"],
      env: { ...env, AO_ENGINE_INSTALL: "off" },
      shell: false,
      timeout: 3_000,
      killSignal: "SIGKILL",
    });
  } catch {
    // Capture is advisory. The harness always keeps the original tool response.
  } finally {
    clearTimeout(deadline);
  }
}

const launcher = process.argv[2];
if (launcher !== undefined && process.env.AO_ENGINE !== "python") await capture(launcher);
