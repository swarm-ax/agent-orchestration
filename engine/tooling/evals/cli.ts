import { readFileSync, writeFileSync } from "node:fs";
import process from "node:process";
import { parseArgs } from "node:util";

import { budgetFile, monthlyTrials, reserve } from "./budget.ts";
import { processAgent, runEvals, type Agent, type Mode, type Report } from "./run.ts";
import { loadScenarios } from "./scenarios.ts";
import { aggregate, compare, flips } from "./stats.ts";

export interface Io {
  agent?: Agent;
  env: NodeJS.ProcessEnv;
  write: (text: string) => void;
  now?: Date;
}

function summarize(report: Report, baseline: Report | undefined): string[] {
  const lines: string[] = [];
  for (const [mode, entry] of Object.entries(report.modes))
    lines.push(
      `${mode}: pass^${report.k}=${aggregate(entry.outcomes, report.k).toFixed(3)} calls=${entry.calls} tokens=${entry.tokens}`,
    );
  const { cli, mcp } = report.modes;
  if (cli !== undefined && mcp !== undefined) {
    const result = compare(cli.outcomes, mcp.outcomes, report.k);
    lines.push(
      `cli-vs-mcp: difference=${result.difference.toFixed(3)} one-se=${result.standardError.toFixed(3)} within=${result.within}`,
    );
  }
  for (const [mode, entry] of Object.entries(report.modes)) {
    const before = baseline?.modes[mode as Mode];
    if (before === undefined) continue;
    const moved = flips(before.outcomes, entry.outcomes);
    const result = compare(before.outcomes, entry.outcomes, report.k);
    lines.push(
      `advisory: ${mode} vs baseline: flips=${moved.length === 0 ? "none" : moved.join(",")} difference=${result.difference.toFixed(3)} within-one-se=${result.within}`,
    );
  }
  return lines;
}

function loadBaseline(path: string, k: number): Report {
  let report: Report;
  try {
    report = JSON.parse(readFileSync(path, "utf8")) as Report;
  } catch {
    throw new Error(`action: ${path} is not a readable eval report; pass a file written by --out`);
  }
  const outcomes = Object.values(report.modes).flatMap((entry) => entry.outcomes);
  if (outcomes.some((outcome) => outcome.trials < k))
    throw new Error(
      `action: ${path} ran fewer than ${k} trials per scenario; rerun it with --k ${k}`,
    );
  return report;
}

export async function main(argv: string[], io: Io): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: {
      mode: { type: "string", default: "both" },
      k: { type: "string", default: "3" },
      split: { type: "string", default: "held-out" },
      model: { type: "string" },
      out: { type: "string" },
      baseline: { type: "string" },
      agent: { type: "string" },
      "timeout-ms": { type: "string", default: "600000" },
    },
  });
  const k = Number(values.k);
  const asked = values.mode;
  const modes: Mode[] | undefined =
    asked === "both" ? ["cli", "mcp"] : asked === "cli" || asked === "mcp" ? [asked] : undefined;
  if (!Number.isSafeInteger(k) || k < 1 || modes === undefined) {
    console.error("action: pass --k as a positive integer and --mode as cli, mcp or both");
    return 2;
  }
  const timeout = Number(values["timeout-ms"]);
  if (!Number.isSafeInteger(timeout) || timeout < 1) {
    console.error("action: pass --timeout-ms as a positive integer");
    return 2;
  }
  let baseline: Report | undefined;
  try {
    baseline = values.baseline === undefined ? undefined : loadBaseline(values.baseline, k);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 2;
  }
  const command = (values.agent ?? io.env.AO_EVALS_AGENT ?? "")
    .split(" ")
    .filter((part) => part !== "");
  const agent = io.agent ?? (command.length === 0 ? undefined : processAgent(command, timeout));
  if (agent === undefined) {
    console.error(
      "action: pass --agent '<command>' (or set AO_EVALS_AGENT); it reads one JSON request and prints one JSON trial record",
    );
    return 2;
  }
  const scenarios = loadScenarios().filter(
    (item) => values.split === "all" || item.split === values.split,
  );
  try {
    reserve(budgetFile(io.env), scenarios.length * modes.length * k, monthlyTrials(io.env), io.now);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
  const report = await runEvals({ scenarios, agent, modes, k, model: values.model });
  if (values.out !== undefined) writeFileSync(values.out, JSON.stringify(report, null, 1));
  io.write(summarize(report, baseline).join("\n") + "\n");
  return 0;
}

if (import.meta.main)
  process.exitCode = await main(process.argv.slice(2), {
    env: process.env,
    write: (text) => process.stdout.write(text),
  });
