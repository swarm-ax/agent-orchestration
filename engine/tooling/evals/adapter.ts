import { spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import process from "node:process";
import { text } from "node:stream/consumers";

import { record } from "../../src/contracts.ts";
import type { Call } from "./normalize.ts";
import type { Mode } from "./run.ts";
import { collectFiles, makeSandbox, removeSandbox } from "./sandbox.ts";
import { loadScenarios } from "./scenarios.ts";

interface Request {
  scenario: string;
  mode: Mode;
  prompt: string;
  model?: string;
}

const placeholders = ["prompt_file", "sandbox", "mcp_config", "model", "skill"];
const tailBytes = 65_536;

export function parseRequest(input: string): Request | string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(input);
  } catch {
    parsed = undefined;
  }
  if (
    !record(parsed) ||
    typeof parsed.scenario !== "string" ||
    (parsed.mode !== "cli" && parsed.mode !== "mcp") ||
    typeof parsed.prompt !== "string" ||
    (parsed.model !== undefined && typeof parsed.model !== "string")
  )
    return "action: send one JSON request {scenario, mode, prompt, trial, model?} on stdin";
  const { scenario, mode, prompt, model } = parsed;
  return model === undefined ? { scenario, mode, prompt } : { scenario, mode, prompt, model };
}

// Split on spaces like the runner's --agent, then fill each placeholder inside its token, so
// `--config={mcp_config}` works as well as a separate `{mcp_config}`.
export function expand(template: string, values: Record<string, string>): string[] | string {
  const tokens = template.split(" ").filter((part) => part !== "");
  if (tokens.length === 0)
    return "action: set AO_EVALS_HARNESS to the command template that runs one headless agent";
  const filled: string[] = [];
  for (const token of tokens) {
    let out = token;
    for (const name of placeholders) {
      if (!out.includes(`{${name}}`)) continue;
      const value = values[name];
      if (value === undefined)
        return `action: AO_EVALS_HARNESS uses {${name}}; pass --model to the runner or drop it`;
      out = out.replaceAll(`{${name}}`, value);
    }
    filled.push(out);
  }
  return filled;
}

// The convention for AO_EVALS_TOKENS_FROM=stdout: the last harness stdout line that is a JSON
// object with a finite number `tokens`.
export function tokensFrom(output: string): number | undefined {
  for (const line of output.split("\n").toReversed()) {
    try {
      const parsed: unknown = JSON.parse(line);
      if (record(parsed) && typeof parsed.tokens === "number" && Number.isFinite(parsed.tokens))
        return parsed.tokens;
    } catch {
      continue;
    }
  }
  return undefined;
}

export function readCalls(log: string): Call[] {
  return log
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as Call);
}

// The adapter leads its own process group (the runner starts it detached), so every other
// member of that group is a descendant of the harness: end them all, whatever signals they trap.
// Only the standalone entry point owns its group; imported by a test it must not touch it.
let ownsGroup = false;
function killDescendants(): void {
  if (!ownsGroup) return;
  const listing = spawnSync("ps", ["-A", "-o", "pid=,pgid="], { encoding: "utf8" });
  const rows = (listing.error === undefined ? listing.stdout : "").split("\n");
  for (const row of rows) {
    const [pid = 0, group = 0] = row.trim().split(" ").filter(Boolean).map(Number);
    if (group === process.pid && pid !== process.pid && pid > 0) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Already gone.
      }
    }
  }
}

type Finished = { code: number | null; output: string; error?: string };

function runHarness(command: string[], env: NodeJS.ProcessEnv, cwd: string): Promise<Finished> {
  const [program = "", ...args] = command;
  // Same process group as the adapter: the runner's group kill on timeout reaches the harness.
  const child = spawn(program, args, { stdio: ["ignore", "pipe", "ignore"], env, cwd });
  const stop = () => {
    child.kill("SIGTERM");
    killDescendants();
  };
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.once(signal, stop);
  let output = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    output = (output + chunk).slice(-tailBytes);
  });
  return new Promise((resolve) => {
    child.once("error", (error) => resolve({ code: null, output, error: error.message }));
    // Wait for `exit`, not `close`: a helper that kept the harness's stdout open would delay
    // `close` until it ends. A short grace lets the last output lines arrive.
    child.once("exit", (code) => {
      // Past the grace the pipe is closed too, or a helper that holds it would keep us alive.
      const grace = setTimeout(() => {
        child.stdout.destroy();
        resolve({ code, output });
      }, 300);
      child.once("close", () => {
        clearTimeout(grace);
        resolve({ code, output });
      });
    });
  });
}

async function trial(request: Request, env: NodeJS.ProcessEnv): Promise<string> {
  const scenario = loadScenarios().find((item) => item.id === request.scenario);
  if (scenario === undefined)
    throw new Error(
      `action: ${request.scenario} is not in evals/scenarios.json; update the checkout`,
    );
  const names = (scenario.state ?? []).map((check) => check.file);
  const tokensFromStdout = (env.AO_EVALS_TOKENS_FROM ?? "") === "stdout";
  if (!tokensFromStdout && (env.AO_EVALS_TOKENS_FROM ?? "") !== "")
    throw new Error("action: set AO_EVALS_TOKENS_FROM to stdout or unset it");
  // Cleanup and the signal exit are in place before the sandbox exists, so a signal or an error
  // while it is being built still removes what was created.
  let root: string | undefined;
  const cleanup = () => {
    killDescendants();
    if (root !== undefined) removeSandbox(root);
  };
  process.once("exit", cleanup);
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const)
    process.once(signal, () => process.exit(1));
  try {
    const sandbox = makeSandbox(request.mode, request.prompt, env, (made) => {
      root = made;
    });
    const values = {
      ...sandbox.values,
      ...(request.model === undefined ? {} : { model: request.model }),
    };
    const command = expand(env.AO_EVALS_HARNESS ?? "", values);
    if (typeof command === "string") throw new Error(command);
    const done = await runHarness(command, sandbox.env, sandbox.work);
    if (done.error !== undefined)
      throw new Error(`action: the harness did not start (${done.error}); fix AO_EVALS_HARNESS`);
    if (done.code !== 0)
      throw new Error(
        `action: the harness exited ${String(done.code)}; run the template by hand to see its output`,
      );
    const calls = readCalls(readFileSync(sandbox.log, "utf8"));
    if (calls.some((call) => call.kind !== request.mode))
      throw new Error(
        `action: the ${request.mode} trial reached the other route; disable shell tools in the harness template for mcp trials`,
      );
    const files = collectFiles(sandbox.work, names);
    const tokens = tokensFromStdout ? tokensFrom(done.output) : undefined;
    return JSON.stringify({
      calls,
      ...(names.length > 0 ? { files } : {}),
      ...(tokens === undefined ? {} : { tokens }),
    });
  } finally {
    cleanup();
  }
}

async function runAdapter(input: string, env: NodeJS.ProcessEnv): Promise<number> {
  const request = parseRequest(input);
  if (typeof request === "string") {
    console.error(request);
    return 2;
  }
  try {
    process.stdout.write((await trial(request, env)) + "\n");
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

if (import.meta.main) {
  ownsGroup = true;
  process.exitCode = await runAdapter(await text(process.stdin), process.env);
}
