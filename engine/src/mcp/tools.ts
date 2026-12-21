import { Buffer } from "node:buffer";

import { isRpcResponse, record } from "../contracts.ts";
import { utf8Prefix } from "../review-pack/distill.ts";
import { allowed, buildArgv, findOp, kindOf, ops, ToolInputError, type ToolName } from "./ops.ts";

export interface ToolResult {
  content: { type: "text"; text: string }[];
  structuredContent: Record<string, unknown>;
  isError?: boolean;
}
export type Send = (request: unknown) => Promise<unknown>;
export interface ToolDeps {
  send: Send;
  byteBudget: number;
}

const toolNames: ToolName[] = ["orch_query", "orch_step", "orch_mutate"];
const batchLimit = 16;

const outputSchema = {
  type: "object",
  properties: {
    op: { type: "string" },
    status: { type: "integer" },
    output: { type: "object" },
    stdout: { type: "string" },
    stderr: { type: "string" },
    truncated: { type: "boolean" },
    omitted_bytes: { type: "integer" },
    results: { type: "array", items: { type: "object" } },
  },
  required: ["op", "status"],
};

function properties(tool: ToolName): Record<string, unknown> {
  const names = new Set<string>();
  for (const op of Object.values(ops)) {
    if (op.tool === tool) allowed(op, tool !== "orch_query").forEach((name) => names.add(name));
  }
  const schema: Record<string, unknown> = {};
  for (const name of names) {
    if (name === "op")
      schema.op = { enum: Object.keys(ops).filter((key) => ops[key]?.tool === tool) };
    else if (name === "extra") schema.extra = { type: "array", items: { type: "string" } };
    else schema[name] = { type: kindOf(name) };
  }
  return schema;
}

export function listTools(): Record<string, unknown>[] {
  const coarse = toolNames.map((name) => ({
    name,
    description: {
      orch_query: "Bounded reads and checks. Rare flags go in extra.",
      orch_step: "Decision gates: select, escalate, dispatch checks.",
      orch_mutate: "Idempotent writes. Reuse idempotency_key only to replay a call.",
    }[name],
    inputSchema: {
      type: "object",
      properties: properties(name),
      required: name === "orch_mutate" ? ["op", "idempotency_key"] : ["op"],
    },
    outputSchema,
  }));
  const grouped = {
    name: "orch_batch",
    description: "Several operations in one call; stops at the first hold unless continue_on_hold.",
    inputSchema: {
      type: "object",
      properties: {
        ops: {
          type: "array",
          maxItems: batchLimit,
          items: {
            type: "object",
            properties: { tool: { enum: toolNames } },
            required: ["tool", "op"],
          },
        },
        continue_on_hold: { type: "boolean" },
      },
      required: ["ops"],
    },
    outputSchema,
  };
  return [...coarse, grouped];
}

function failure(text: string, op = "error"): ToolResult {
  return {
    content: [{ type: "text", text }],
    structuredContent: { op, status: 1, stderr: text },
    isError: true,
  };
}

export const disabled = (): ToolResult =>
  failure("action: AO_MCP=0 disables this server; run the orch CLI instead");

const textOf = (value: unknown): string => (typeof value === "string" ? value : "");

function headline(stdout: string, status: number): string {
  const lines = stdout.split("\n").filter((line) => line.trim() !== "");
  const action = lines.findLast((line) => line.includes("action: "));
  return utf8Prefix(action ?? lines[0] ?? (status === 0 ? "ok" : `status ${String(status)}`), 400);
}

function shape(name: string, reply: unknown, byteBudget: number): ToolResult {
  if (!isRpcResponse(reply))
    return failure("action: the dispatcher reply was invalid; check history before retrying", name);
  if ("error" in reply) return failure(reply.error.message, name);
  const { result } = reply;
  const full = textOf("stdout" in result ? result.stdout : "");
  const stdout = utf8Prefix(full, byteBudget);
  const stderr = utf8Prefix(result.stderr, byteBudget);
  const structured: Record<string, unknown> = { op: name, status: result.status };
  if ("output" in result) structured.output = result.output;
  else structured.stdout = stdout;
  if (stderr !== "") structured.stderr = stderr;
  const omitted = Buffer.byteLength(full) - Buffer.byteLength(stdout);
  if (omitted > 0) Object.assign(structured, { truncated: true, omitted_bytes: omitted });
  const text =
    "output" in result ? result.output.decision.summary : headline(stdout, result.status);
  return {
    content: [{ type: "text", text }],
    structuredContent: structured,
    isError: result.status === 1,
  };
}

async function single(tool: ToolName, args: unknown, deps: ToolDeps): Promise<ToolResult> {
  try {
    const { name, op, args: input } = findOp(tool, args);
    const argv = buildArgv(name, op, input);
    const reply = await deps.send({
      jsonrpc: "2.0",
      id: 1,
      method: op.rpc,
      params: { command: op.command, argv },
    });
    return shape(name, reply, deps.byteBudget);
  } catch (error) {
    if (error instanceof ToolInputError) return failure(error.message);
    return failure(
      "action: the call did not finish; check history with orch_query before retrying with the same idempotency_key",
    );
  }
}

async function batch(args: unknown, deps: ToolDeps): Promise<ToolResult> {
  const items = record(args) ? args.ops : undefined;
  if (!Array.isArray(items) || items.length === 0 || items.length > batchLimit)
    return failure(`action: pass ops as 1 to ${batchLimit} operations`, "batch");
  const keepGoing = record(args) && args.continue_on_hold === true;
  const results: Record<string, unknown>[] = [];
  let hold = 0;
  let failed = false;
  for (const item of items) {
    const tool = record(item) ? toolNames.find((name) => name === item.tool) : undefined;
    const { tool: _tool, ...rest } = record(item) ? item : {};
    const result = tool
      ? await single(tool, rest, deps)
      : failure("action: pass tool as orch_query, orch_step or orch_mutate");
    results.push(result.structuredContent);
    const code = result.structuredContent.status;
    if (typeof code === "number" && code !== 0) {
      failed ||= code === 1;
      hold = Math.max(hold, code);
      if (failed || !keepGoing) break;
    }
  }
  const status = failed ? 1 : hold;
  return {
    content: [{ type: "text", text: `${results.length} of ${items.length} operations ran` }],
    structuredContent: { op: "batch", status, results },
    isError: status === 1,
  };
}

export function callTool(name: string, args: unknown, deps: ToolDeps): Promise<ToolResult> {
  if (name === "orch_batch") return batch(args, deps);
  const tool = toolNames.find((candidate) => candidate === name);
  return tool === undefined
    ? Promise.resolve(failure(`action: use one of ${[...toolNames, "orch_batch"].join(", ")}`))
    : single(tool, args, deps);
}
