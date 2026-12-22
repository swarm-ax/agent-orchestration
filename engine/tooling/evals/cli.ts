import {
  accessSync,
  constants,
  lstatSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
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
    const ids = new Set(entry.outcomes.map((outcome) => outcome.scenario));
    const common = before.outcomes.filter((outcome) => ids.has(outcome.scenario));
    const current = entry.outcomes.filter((outcome) =>
      common.some((old) => old.scenario === outcome.scenario),
    );
    const moved = flips(common, current);
    const result = compare(common, current, report.k);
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
      entry.outcomes.length > 0 &&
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

function loadBaseline(path: string, k: number, modes: Mode[], split: string): Report {
  let report: unknown;
  try {
    // A named pipe or device would block the read: only a regular file is a report.
    if (!statSync(path).isFile()) throw new Error("not a file");
    report = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    report = undefined;
  }
  if (!wellFormed(report))
    throw new Error(`action: ${path} is not a readable eval report; pass a file written by --out`);
  if (Object.keys(report.modes).length === 0)
    throw new Error(`action: ${path} holds no results; pass a report written by --out`);
  const outcomes = modes.flatMap((mode) => report.modes[mode]?.outcomes ?? []);
  if (outcomes.some((outcome) => outcome.trials < k))
    throw new Error(
      `action: ${path} ran fewer than ${k} trials per scenario; rerun it with --k ${k}`,
    );
  requireOverlap(path, report, split, modes);
  return report;
}

function requireOverlap(path: string, baseline: Report, split: string, modes: Mode[]): void {
  const wanted = new Set(
    loadScenarios()
      .filter((item) => split === "all" || item.split === split)
      .map((item) => item.id),
  );
  const held = modes.flatMap((mode) => baseline.modes[mode]?.outcomes ?? []);
  if (!held.some((outcome) => wanted.has(outcome.scenario)))
    throw new Error(
      `action: ${path} holds no ${split} scenario for ${modes.join(" or ")}; rerun it with the same --mode and --split`,
    );
}

function saved(report: Report, out: string): boolean {
  try {
    writeFileSync(out, JSON.stringify(report, null, 1), { flag: "wx" });
    return true;
  } catch {
    return false;
  }
}

function options(argv: string[]) {
  try {
    return parseArgs({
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
    }).values;
  } catch (error) {
    return `action: ${error instanceof Error ? error.message : String(error)}; see evals/README.md for the options`;
  }
}

// The budget file is created by the reservation, so a report path that resolves to it would only
// fail after every trial had run.
function isBudgetPath(out: string, budget: string): boolean {
  try {
    return (
      join(realpathSync(dirname(out)), basename(out)) ===
      join(realpathSync(dirname(budget)), basename(budget))
    );
  } catch {
    return false;
  }
}

function outFault(out: string, budget: string): string | undefined {
  if (out === "" || out.endsWith("/"))
    return `action: pass a new report file path to --out, not ${out === "" ? "an empty value" : out}`;
  try {
    if (lstatSync(out, { throwIfNoEntry: false }) !== undefined)
      return `action: pass a new report file path to --out; ${out} already exists`;
    if (isBudgetPath(out, budget))
      return `action: pass a report path other than the trial budget file ${budget}`;
    accessSync(dirname(out), constants.W_OK);
    return undefined;
  } catch {
    return `action: create the directory of --out ${out} and make it writable`;
  }
}

function agentCommand(text: string): string[] {
  return text.split(" ").filter((part) => part !== "");
}

function validated(
  rawK: string,
  asked: string,
  rawTimeout: string,
  split: string,
): { k: number; modes: Mode[]; timeout: number } | string {
  const k = Number(rawK);
  const modes: Mode[] | undefined =
    asked === "both" ? ["cli", "mcp"] : asked === "cli" || asked === "mcp" ? [asked] : undefined;
  if (!Number.isSafeInteger(k) || k < 1 || modes === undefined)
    return "action: pass --k as a positive integer and --mode as cli, mcp or both";
  if (split !== "held-out" && split !== "dev" && split !== "all")
    return "action: pass --split as held-out, dev or all";
  const timeout = Number(rawTimeout);
  if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > maxTimeout)
    return `action: pass --timeout-ms as an integer from 1 to ${maxTimeout}`;
  return { k, modes, timeout };
}

export async function main(argv: string[], io: Io): Promise<number> {
  const values = options(argv);
  if (typeof values === "string") {
    console.error(values);
    return 2;
  }
  const limits = validated(values.k, values.mode, values["timeout-ms"], values.split);
  if (typeof limits === "string") {
    console.error(limits);
    return 2;
  }
  const { k, modes, timeout } = limits;
  let baseline: Report | undefined;
  try {
    baseline =
      values.baseline === undefined
        ? undefined
        : loadBaseline(values.baseline, k, modes, values.split);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 2;
  }
  const unusable = values.out === undefined ? undefined : outFault(values.out, budgetFile(io.env));
  if (unusable !== undefined) {
    console.error(unusable);
    return 2;
  }
  const command = agentCommand(values.agent ?? io.env.AO_EVALS_AGENT ?? "");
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
  let report: Report;
  try {
    report = await runEvals({ scenarios, agent, modes, k, model: values.model });
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
  if (values.out !== undefined && !saved(report, values.out)) {
    io.write(summarize(report, baseline).join("\n") + "\n");
    console.error(
      `action: the report could not be created at ${values.out}; the trials ran and are summarized above`,
    );
    return 1;
  }
  io.write(summarize(report, baseline).join("\n") + "\n");
  return 0;
}

if (import.meta.main)
  process.exitCode = await main(process.argv.slice(2), {
    env: process.env,
    write: (text) => process.stdout.write(text),
  });
