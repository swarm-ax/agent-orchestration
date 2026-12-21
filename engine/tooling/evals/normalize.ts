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

function step(command: string, tokens: string[]): Step {
  const args: string[] = [];
  const flags: string[] = [];
  for (const token of tokens) {
    if (!token.startsWith("--")) {
      args.push(token);
      continue;
    }
    if (!ignored.has(token.split("=")[0] ?? "")) flags.push(token);
  }
  return { command, args, flags, tokens };
}

function fromCli(argv: string[]): Step {
  const index = argv.findIndex((token) => entrypoints.has(token.split("/").pop() ?? ""));
  const tokens = index < 0 ? argv.slice(1) : argv.slice(index + 1);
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
    const found = findOp(tool as ToolName, { idempotency_key: "x", ...args });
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
