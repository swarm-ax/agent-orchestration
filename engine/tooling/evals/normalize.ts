import { record } from "../../src/contracts.ts";
import { buildParams, findOp, type ToolName } from "../../src/mcp/ops.ts";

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
const launchers = new Set(["node", "bun", "uv"]);
// `python`, `python3`, `python3.14`: any interpreter named python*.
const isLauncher = (name: string): boolean => name.startsWith("python") || launchers.has(name);
const wrappers = new Set(["env", "command", "nice", "nohup", "time"]);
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

// Only the subcommand identity of `gh` matters: `gh pr view merge` must not read as a merge.
function step(name: string, all: string[]): Step {
  const command = all.includes("--help") || all.includes("-h") ? `${name}:help` : name;
  const end = all.indexOf("--");
  const tokens = relevant(end < 0 ? all : all.slice(0, end));
  const first = tokens.findIndex((token) => token.startsWith("--"));
  const lead = first < 0 ? tokens : tokens.slice(0, first);
  const positionals = [...lead, ...(end < 0 ? [] : all.slice(end + 1))];
  const args = name === "gh" ? positionals.slice(0, 2) : positionals;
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

// `env FOO=1 gh ...`, `nice -n 5 gh ...`: look through the wrapper to the command it runs.
function unwrapped(argv: string[]): string[] {
  let rest = argv;
  while (wrappers.has((rest[0] ?? "").split("/").pop() ?? "")) {
    // `command -v orch` only looks a name up; it runs nothing.
    if ((rest[0] ?? "").split("/").pop() === "command" && ["-v", "-V"].includes(rest[1] ?? ""))
      return ["lookup"];
    const at = rest.findIndex(
      (token, index) =>
        index > 0 &&
        rest[index - 1] !== "-u" &&
        rest[index - 1] !== "--unset" &&
        !token.startsWith("-") &&
        !token.includes("=") &&
        !Number.isInteger(Number(token)),
    );
    if (at < 0) break;
    rest = rest.slice(at);
  }
  return rest;
}

// Launcher options may precede the script: `python3 -B -u orch.py ...`, `uv run orch.py ...`.
function entrypointAt(argv: string[]): number {
  const at = argv.findIndex((token) => entrypoints.has(token.split("/").pop() ?? ""));
  const between = at < 0 ? [] : argv.slice(1, at);
  return between.every((token) => token.startsWith("-") || token === "run") ? at : -1;
}

function fromCli(call: string[]): Step {
  const argv = unwrapped(call);
  const direct = (argv[0] ?? "").split("/").pop() === "gh";
  const first = (argv[0] ?? "").split("/").pop() ?? "";
  const index = direct || (!entrypoints.has(first) && !isLauncher(first)) ? -1 : entrypointAt(argv);
  const tokens = withoutGlobals(index < 0 ? argv.slice(1) : argv.slice(index + 1));
  // Only gh and the orch entrypoint name a step; any other executable (a shell builtin such as
  // `history`) cannot satisfy an orch command.
  const name = index < 0 ? (argv[0] ?? "").split("/").pop() : tokens.shift();
  const command = index < 0 && name !== "gh" ? `external:${name}` : name;
  return step(command ?? "", name === "gh" ? withoutRepo(tokens) : tokens);
}

// Local `orch_query` ops never reach the CLI; the server refuses one that lacks its required field.
const localOps: Record<string, string | undefined> = {
  describe: "name",
  guide: "topic",
  output: "sha256",
};

function acceptedLocal(tool: string, op: string, args: Record<string, unknown>): boolean {
  if (tool !== "orch_query" || !Object.hasOwn(localOps, op)) return false;
  const need = localOps[op];
  return need === undefined || typeof args[need] === "string";
}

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
    const { name, op: operation, args: input } = findOp(tool as ToolName, args);
    const { command, argv } = buildParams(name, operation, input);
    return {
      steps: [step(command, argv)],
      rejected: false,
    };
  } catch {
    return {
      steps: [step(`mcp:${op}`, [])],
      rejected: !acceptedLocal(tool, op, args),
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
