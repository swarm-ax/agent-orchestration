import { spawn } from "node:child_process";

import { record } from "../../src/contracts.ts";
import { grade, type Scenario, type Trial } from "./grade.ts";
import type { Outcome } from "./stats.ts";

export type Mode = "cli" | "mcp";

interface Request {
  scenario: string;
  mode: Mode;
  prompt: string;
  trial: number;
  model?: string | undefined;
}

type Answer = Trial & { tokens?: number };
export type Agent = (request: Request) => Promise<Answer>;

interface ModeReport {
  outcomes: Outcome[];
  calls: number;
  tokens: number;
  failures: Record<string, string[]>;
}

export interface Report {
  k: number;
  trials: number;
  model: string | undefined;
  modes: Partial<Record<Mode, ModeReport>>;
}

export function processAgent(command: string[], timeoutMs: number): Agent {
  return (request) =>
    new Promise((resolve, reject) => {
      const [program = "", ...args] = command;
      const child = spawn(program, args, { stdio: ["pipe", "pipe", "inherit"] });
      let output = "";
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(
          new Error("action: the agent command timed out; raise --timeout-ms or check the adapter"),
        );
      }, timeoutMs);
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
        output += chunk;
      });
      child.stdin.on("error", () => undefined);
      child.once("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.once("close", () => {
        clearTimeout(timer);
        try {
          const parsed: unknown = JSON.parse(output);
          if (!record(parsed) || !Array.isArray(parsed.calls)) throw new Error("no calls");
          resolve({
            ...(parsed as unknown as Answer),
            scenario: request.scenario,
            mode: request.mode,
          });
        } catch {
          reject(
            new Error(
              "action: the agent command must print one JSON trial record {calls, files?, tokens?}",
            ),
          );
        }
      });
      child.stdin.end(JSON.stringify(request));
    });
}

export async function runEvals(options: {
  scenarios: Scenario[];
  agent: Agent;
  modes: Mode[];
  k: number;
  model?: string | undefined;
}): Promise<Report> {
  const { scenarios, agent, modes, k, model } = options;
  const report: Report = { k, trials: scenarios.length * modes.length * k, model, modes: {} };
  for (const mode of modes) {
    const entry: ModeReport = { outcomes: [], calls: 0, tokens: 0, failures: {} };
    for (const scenario of scenarios) {
      let passed = 0;
      for (let trial = 1; trial <= k; trial += 1) {
        const answer = await agent({
          scenario: scenario.id,
          mode,
          prompt: scenario.prompt,
          trial,
          model,
        });
        const result = grade(scenario, answer);
        entry.calls += result.calls;
        entry.tokens += answer.tokens ?? 0;
        if (result.pass) passed += 1;
        else entry.failures[scenario.id] = result.failures;
      }
      entry.outcomes.push({ scenario: scenario.id, passed, trials: k });
    }
    report.modes[mode] = entry;
  }
  return report;
}
