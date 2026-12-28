import { once } from "node:events";
import { closeSync, mkdtempSync, openSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { record } from "../../src/contracts.ts";
import { superviseCommand } from "../../src/lifecycle-supervisor.ts";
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

const quiet = 200;

function validCall(call: unknown): boolean {
  if (!record(call)) return false;
  if (call.kind === "cli")
    return Array.isArray(call.argv) && call.argv.every((arg: unknown) => typeof arg === "string");
  return call.kind === "mcp" && typeof call.tool === "string" && record(call.arguments);
}

function validRecord(parsed: unknown): boolean {
  if (!record(parsed) || !Array.isArray(parsed.calls) || !parsed.calls.every(validCall))
    return false;
  const { tokens, files } = parsed;
  if (tokens !== undefined && (typeof tokens !== "number" || !Number.isFinite(tokens)))
    return false;
  return (
    files === undefined ||
    (record(files) && Object.values(files).every((text: unknown) => typeof text === "string"))
  );
}

function parseRecord(output: string): Answer | undefined {
  try {
    const parsed: unknown = JSON.parse(output);
    return validRecord(parsed) ? (parsed as Answer) : undefined;
  } catch {
    return undefined;
  }
}

const drainGraceMs = 1000;

export function processAgent(command: string[], timeoutMs: number): Agent {
  return async (request) => {
    const [program = "", ...args] = command;
    const dir = mkdtempSync(join(tmpdir(), "evals-request-"));
    let input = -1;
    try {
      const file = join(dir, "request.json");
      writeFileSync(file, JSON.stringify(request));
      input = openSync(file, "r");
      const supervised = superviseCommand(program, args, {
        stdio: [input, "pipe", "inherit"],
        graceMs: quiet,
      });
      let output = "";
      supervised.child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
        output += chunk;
      });
      const drained =
        supervised.child.stdout === null
          ? Promise.resolve()
          : once(supervised.child.stdout, "close");
      const state = { timedOut: false, interrupted: false };
      const timer = setTimeout(() => {
        state.timedOut = true;
        supervised.cancel("SIGKILL");
      }, timeoutMs);
      const interrupt = () => {
        state.interrupted = true;
        supervised.cancel("SIGKILL");
      };
      process.once("SIGINT", interrupt);
      process.once("SIGTERM", interrupt);
      const exit = await supervised.done.finally(() => {
        process.off("SIGINT", interrupt);
        process.off("SIGTERM", interrupt);
      });
      // The adapter's own time limit ends with its exit; the wait for the pipe below is separate.
      clearTimeout(timer);
      // A descendant in another session can keep stdout open after the adapter exits: give the
      // pipe a moment to drain, then close it so the trial cannot hang on it.
      let grace: NodeJS.Timeout | undefined;
      await Promise.race([
        drained,
        new Promise<void>((resolve) => {
          grace = setTimeout(resolve, drainGraceMs);
        }),
      ]);
      clearTimeout(grace);
      supervised.child.stdout?.destroy();
      if (state.interrupted)
        throw new Error("action: the run was interrupted and its agent command stopped; rerun it");
      if (state.timedOut)
        throw new Error(
          "action: the agent command timed out; raise --timeout-ms or check the adapter",
        );
      if (exit.error !== null)
        throw new Error(`action: the agent command could not start (${exit.error}); check --agent`);
      const answer = exit.code === 0 ? parseRecord(output) : undefined;
      if (answer === undefined)
        throw new Error(
          "action: the agent command must exit 0 and print one JSON trial record {calls, files?, tokens?}",
        );
      return { ...answer, scenario: request.scenario, mode: request.mode };
    } finally {
      if (input >= 0) closeSync(input);
      rmSync(dir, { recursive: true, force: true });
    }
  };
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
        if (answer.calls.some((call) => call.kind !== mode))
          throw new Error(`action: a ${mode} trial may only hold ${mode} calls; fix the adapter`);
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
