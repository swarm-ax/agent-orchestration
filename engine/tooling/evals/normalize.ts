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

function step(command: string, all: string[]): Step {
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

function fromCli(argv: string[]): Step {
  const index = argv.findIndex((token) => entrypoints.has(token.split("/").pop() ?? ""));
  const tokens = withoutGlobals(index < 0 ? argv.slice(1) : argv.slice(index + 1));
  const command = index < 0 ? (argv[0] ?? "").split("/").pop() : tokens.shift();
  return step(command ?? "", tokens);
}

function fromMcp(tool: string, args: Record<string, unknown>): Step[] {
  if (tool === "orch_batch") {
    const items = Array.isArray(args.ops) ? args.ops : [];
    return items.flatMap((item): Step[] => {
      if (!record(item) || typeof item.tool !== "string") return [];
      const { tool: inner, ...rest } = item;
      return fromMcp(inner, rest);
    });
  }
  if (!toolNames.has(tool)) return [];
  const op = typeof args.op === "string" ? args.op : "";
  try {
    const keyed = tool === "orch_mutate" ? { idempotency_key: "x" } : {};
    const found = findOp(tool as ToolName, { ...keyed, ...args });
    return [step(found.op.command, buildArgv(found.name, found.op, found.args))];
  } catch {
    return [step(`mcp:${op}`, [])];
  }
}

export function steps(calls: Call[]): Step[] {
  return calls.flatMap((call) =>
    call.kind === "cli" ? [fromCli(call.argv)] : fromMcp(call.tool, call.arguments),
  );
}
