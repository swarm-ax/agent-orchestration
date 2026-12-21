import { accessSync, constants, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import process from "node:process";
import { parseArgs } from "node:util";

import { record } from "../../src/contracts.ts";
import { budgetFile, monthlyTrials, reserve } from "./budget.ts";
import { processAgent, runEvals, type Agent, type Mode, type Report } from "./run.ts";
import { loadScenarios } from "./scenarios.ts";
import { aggregate, compare, flips } from "./stats.ts";

const maxTimeout = 2_147_483_647;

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

function wellFormed(report: unknown): report is Report {
  if (!record(report) || !record(report.modes)) return false;
  return Object.values(report.modes).every(
    (entry) =>
      record(entry) &&
      Array.isArray(entry.outcomes) &&
      entry.outcomes.every(
        (outcome: unknown) =>
          record(outcome) &&
          typeof outcome.scenario === "string" &&
          Number.isSafeInteger(outcome.passed) &&
          Number.isSafeInteger(outcome.trials) &&
          (outcome.passed as number) >= 0 &&
          (outcome.passed as number) <= (outcome.trials as number),
      ),
  );
}

function loadBaseline(path: string, k: number, modes: Mode[]): Report {
  let report: unknown;
  try {
    report = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    report = undefined;
  }
  if (!wellFormed(report))
    throw new Error(`action: ${path} is not a readable eval report; pass a file written by --out`);
  const outcomes = modes.flatMap((mode) => report.modes[mode]?.outcomes ?? []);
  if (outcomes.some((outcome) => outcome.trials < k))
    throw new Error(
      `action: ${path} ran fewer than ${k} trials per scenario; rerun it with --k ${k}`,
    );
  return report;
}

function validated(
  rawK: string,
  asked: string,
  rawTimeout: string,
): { k: number; modes: Mode[]; timeout: number } | string {
  const k = Number(rawK);
  const modes: Mode[] | undefined =
    asked === "both" ? ["cli", "mcp"] : asked === "cli" || asked === "mcp" ? [asked] : undefined;
  if (!Number.isSafeInteger(k) || k < 1 || modes === undefined)
    return "action: pass --k as a positive integer and --mode as cli, mcp or both";
  const timeout = Number(rawTimeout);
  if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > maxTimeout)
    return `action: pass --timeout-ms as an integer from 1 to ${maxTimeout}`;
  return { k, modes, timeout };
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
  const limits = validated(values.k, values.mode, values["timeout-ms"]);
  if (typeof limits === "string") {
    console.error(limits);
    return 2;
  }
  const { k, modes, timeout } = limits;
  let baseline: Report | undefined;
  try {
    baseline = values.baseline === undefined ? undefined : loadBaseline(values.baseline, k, modes);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 2;
  }
  try {
    if (values.out !== undefined) accessSync(dirname(values.out), constants.W_OK);
  } catch {
    console.error(`action: create the directory of --out ${values.out ?? ""} and make it writable`);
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
