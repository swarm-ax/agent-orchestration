import { spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import process from "node:process";

import { childEnv, readConfig } from "./sandbox.ts";

// A recorded call keeps the name the agent ran (`orch.py`, `orch`, `gh`) as argv[0], which is
// how the grader finds the entrypoint.
export function shimCall(name: string, args: string[]): { kind: "cli"; argv: string[] } {
  return { kind: "cli", argv: [name, ...args] };
}

// gh answers with a canned success and never touches the network; orch runs the real CLI with
// the sandbox environment and `inner` on PATH, so its own gh calls are not the agent's.
export function runShim(argv: string[]): number {
  const [configPath = "", name = "", ...args] = argv;
  const config = readConfig(configPath);
  if (config.log !== "") appendFileSync(config.log, JSON.stringify(shimCall(name, args)) + "\n");
  if (name === "gh") return 0;
  const [program = "", ...rest] = config.orch;
  const run = spawnSync(program, [...rest, ...args], {
    stdio: "inherit",
    env: childEnv(process.env, config.env),
  });
  return run.status ?? 1;
}

if (import.meta.main) process.exitCode = runShim(process.argv.slice(2));
