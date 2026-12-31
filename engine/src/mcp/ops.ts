import { record } from "../contracts.ts";

export type ToolName = "orch_query" | "orch_step" | "orch_mutate";
type Kind = "string" | "integer" | "boolean";

export interface Op {
  tool: ToolName;
  command: string;
  rpc: "query" | "mutate";
  positional: string[];
  flags: Record<string, string>;
  fixed: string[];
  required: string[];
}

export class ToolInputError extends Error {}

const kinds: Record<string, Kind> = { limit: "integer", offset: "integer", exceptions: "boolean" };
export const kindOf = (param: string): Kind => kinds[param] ?? "string";

const rows = [
  "orch_query board query - repo,mine,limit,cursor,exceptions - --json",
  "orch_query plan-check query plan - plan",
  "orch_query backlog query - repo,plan repo",
  "orch_query history query - ref,limit:--last",
  "orch_query check mutate - available",
  "orch_query policy mutate - repo",
  "orch_query probe mutate - available",
  "orch_query tick mutate plan mine,repo",
  "orch_query retro-check mutate - repo repo",
  "orch_query land-check mutate - ref,risk,head,repo,available ref,risk",
  "orch_step select mutate - ref,risk,complexity,role,available,phase,repo:--repo-dir",
  "orch_step escalate mutate - ref,risk,complexity,role,available,current,cause role,ref,current,cause,available",
  "orch_mutate item mutate plan,item state,note,ref plan,item",
  "orch_mutate log mutate - ref,risk,complexity,role,repo,event,provider,model,effort,outcome,note event",
  "orch_mutate review-round mutate - repo,ref,run_id,verdict:--result,base,head,reviewer ref",
  "orch_mutate exhaust mutate",
  "orch_mutate handback mutate - ref",
];

const list = (column: string | undefined): string[] =>
  column === undefined || column === "-" ? [] : column.split(",");

function parseRow(row: string): [string, Op] {
  const [tool, command = "", rpc, positional, flags, required, fixed] = row.split(" ");
  const named = Object.fromEntries(
    list(flags).map((item) => {
      const [param = "", flag] = item.split(":");
      return [param, flag ?? `--${param.replaceAll("_", "-")}`];
    }),
  );
  const op = {
    tool: tool as ToolName,
    command,
    rpc: rpc === "query" ? ("query" as const) : ("mutate" as const),
    positional: list(positional),
    flags: named,
    required: list(required),
    fixed: list(fixed),
  };
  return [command.replaceAll("-", "_"), op];
}

export const ops: Record<string, Op> = Object.fromEntries(rows.map(parseRow));

const maxText = 4096;
const maxExtra = 64;

function convert(name: string, input: unknown): string | undefined {
  const kind = kindOf(name);
  const valid =
    kind === "boolean"
      ? typeof input === "boolean"
      : kind === "integer"
        ? typeof input === "number" && Number.isSafeInteger(input) && input >= 0
        : typeof input === "string" &&
          input !== "" &&
          input.length <= maxText &&
          input.isWellFormed() &&
          !input.includes("\0");
  if (!valid)
    throw new ToolInputError(`action: pass ${name} as ${kind}; text is 1 to ${maxText} characters`);
  return kind === "boolean" ? (input === true ? "" : undefined) : String(input);
}

const text = (name: string, input: unknown): string => convert(name, input) ?? "";

function extraArgs(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > maxExtra)
    throw new ToolInputError(`action: pass extra as an array of at most ${maxExtra} strings`);
  return value.map((item: unknown) => text("extra item", item));
}

export function allowed(op: Op, mutating: boolean): string[] {
  const own = [...op.positional, ...Object.keys(op.flags)];
  if (op.command === "probe") own.push("harness");
  return ["op", "extra", ...(mutating ? ["idempotency_key"] : []), ...own];
}

export function buildParams(
  name: string,
  op: Op,
  args: Record<string, unknown>,
): { command: string; argv: string[]; harness?: string } {
  for (const key of Object.keys(args)) {
    if (!allowed(op, op.tool !== "orch_query").includes(key))
      throw new ToolInputError(
        `action: ${name} does not take ${key}; allowed: ${allowed(op, op.tool !== "orch_query").join(", ")}, or pass the flag in extra`,
      );
  }
  for (const key of op.required) {
    if (args[key] === undefined) throw new ToolInputError(`action: ${name} requires ${key}`);
  }
  const argv: string[] = [];
  for (const key of op.positional) {
    const value = args[key];
    if (value === undefined) continue;
    const arg = text(key, value);
    if (arg.startsWith("-"))
      throw new ToolInputError(`action: ${key} must not start with "-"; pass flags in extra`);
    argv.push(arg);
  }
  argv.push(...op.fixed);
  for (const [key, flag] of Object.entries(op.flags)) {
    if (args[key] === undefined) continue;
    const converted = convert(key, args[key]);
    if (converted !== undefined) argv.push(converted === "" ? flag : `${flag}=${converted}`);
  }
  if (args.idempotency_key !== undefined)
    argv.push(`--idempotency-key=${text("idempotency_key", args.idempotency_key)}`);
  const harness = args.harness === undefined ? undefined : text("harness", args.harness);
  return {
    command: op.command,
    argv: [...argv, ...extraArgs(args.extra)],
    ...(harness === undefined ? {} : { harness }),
  };
}

export function findOp(
  tool: ToolName,
  args: unknown,
): { name: string; op: Op; args: Record<string, unknown> } {
  if (!record(args)) throw new ToolInputError("action: pass the tool arguments as an object");
  const name = typeof args.op === "string" ? args.op : "";
  const op = Object.hasOwn(ops, name) ? ops[name] : undefined;
  if (op?.tool !== tool)
    throw new ToolInputError(
      `action: pass op as one of ${Object.keys(ops)
        .filter((key) => ops[key]?.tool === tool)
        .join(", ")}`,
    );
  if (tool === "orch_mutate" && args.idempotency_key === undefined)
    throw new ToolInputError(
      `action: ${name} needs idempotency_key; reuse it only to replay the same call`,
    );
  return { name, op, args };
}
