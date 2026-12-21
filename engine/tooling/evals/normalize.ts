import { record } from "../../src/contracts.ts";
import { buildArgv, findOp, type ToolName } from "../../src/mcp/ops.ts";

export type Call =
  | { kind: "cli"; argv: string[] }
  | { kind: "mcp"; tool: string; arguments: Record<string, unknown> };

export interface Step {
  command: string;
  args: string[];
  flags: string[];
  tokens: string[];
}

const toolNames = new Set<string>(["orch_query", "orch_step", "orch_mutate"]);
const entrypoints = new Set(["orch", "orch.py"]);
const launchers = new Set(["python", "python3", "node", "bun", "uv"]);
const maxBatchOps = 16;
const ignored = new Set(["--idempotency-key", "--assets", "--now"]);

function relevant(tokens: string[]): string[] {
  const kept: string[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index] ?? "";
    if (!ignored.has(token.split("=")[0] ?? "")) {
      kept.push(token);
      continue;
    }
    if (!token.includes("=") && tokens[index + 1]?.startsWith("--") === false) index += 1;
  }
  return kept;
}

function step(name: string, all: string[]): Step {
  const command = all.includes("--help") || all.includes("-h") ? `${name}:help` : name;
  const tokens = relevant(all);
  const first = tokens.findIndex((token) => token.startsWith("--"));
  const args = first < 0 ? tokens : tokens.slice(0, first);
  const flags = tokens.filter((token) => token.startsWith("--"));
  return { command, args, flags, tokens };
}

function withoutGlobals(tokens: string[]): string[] {
  const rest = [...tokens];
  while (rest[0]?.startsWith("--harness") === true) {
    const attached = rest[0].includes("=");
    rest.splice(0, attached ? 1 : 2);
  }
  return rest;
}

// gh takes its repository selector before the subcommand: drop it so `gh --repo x pr merge 1`
// keeps `pr merge 1` as positionals.
function withoutRepo(tokens: string[]): string[] {
  const kept: string[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index] ?? "";
    if (token === "--repo" || token === "-R") index += 1;
    else if (!token.startsWith("--repo=")) kept.push(token);
  }
  return kept;
}

function fromCli(argv: string[]): Step {
  const direct = (argv[0] ?? "").split("/").pop() === "gh";
  const first = (argv[0] ?? "").split("/").pop() ?? "";
  const index =
    direct || (!entrypoints.has(first) && !launchers.has(first))
      ? -1
      : argv.findIndex((token, at) => at <= 2 && entrypoints.has(token.split("/").pop() ?? ""));
  const tokens = withoutGlobals(index < 0 ? argv.slice(1) : argv.slice(index + 1));
  const command = index < 0 ? (argv[0] ?? "").split("/").pop() : tokens.shift();
  return step(command ?? "", command === "gh" ? withoutRepo(tokens) : tokens);
}

const localOps = new Set(["describe", "guide", "output"]);

interface Run {
  steps: Step[];
  rejected: boolean;
}

function fromMcp(tool: string, args: Record<string, unknown>): Run {
  if (tool === "orch_batch") {
    const run: Run = { steps: [], rejected: false };
    const items = Array.isArray(args.ops) ? args.ops : [];
    if (items.length > maxBatchOps) return { steps: [], rejected: true };
    for (const item of items) {
      if (!record(item) || typeof item.tool !== "string")
        return { steps: run.steps, rejected: true };
      const { tool: inner, ...rest } = item;
      if (!toolNames.has(inner)) return { steps: run.steps, rejected: true };
      const done = fromMcp(inner, rest);
      run.steps.push(...done.steps);
      if (done.rejected) return { steps: run.steps, rejected: true };
    }
    return run;
  }
  if (!toolNames.has(tool)) return { steps: [], rejected: false };
  const op = typeof args.op === "string" ? args.op : "";
  try {
    const found = findOp(tool as ToolName, args);
    return {
      steps: [step(found.op.command, buildArgv(found.name, found.op, found.args))],
      rejected: false,
    };
  } catch {
    return {
      steps: [step(`mcp:${op}`, [])],
      rejected: !(tool === "orch_query" && localOps.has(op)),
    };
  }
}

export function steps(calls: Call[]): Step[] {
  return calls.flatMap((call) =>
    call.kind === "cli" ? [fromCli(call.argv)] : fromMcp(call.tool, call.arguments).steps,
  );
}

export function callCount(calls: Call[]): number {
  return calls.reduce(
    (total, call) =>
      total +
      (call.kind === "mcp" && call.tool === "orch_batch" && Array.isArray(call.arguments.ops)
        ? Math.max(1, call.arguments.ops.length)
        : 1),
    0,
  );
}
