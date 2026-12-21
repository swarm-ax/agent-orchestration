import { record } from "../contracts.ts";
import { pythonRegex } from "../parity/regex.ts";
import { ops, ToolInputError } from "./ops.ts";
import type { Send } from "./tools.ts";

const commandName = pythonRegex(String.raw`^[a-z][a-z0-9-]*\Z`);
const gap = pythonRegex(String.raw`\s{2,}`);
const choices = pythonRegex(String.raw`\{([^}]*)\}`);

interface Entry {
  flags?: string[];
  name?: string;
  metavar?: string;
  choices?: string[];
  description: string;
}

function entry(spec: string, description: string, positional: boolean): Entry {
  if (positional) return { name: spec, description };
  const parts = spec.split(", ");
  const last = parts.pop() ?? "";
  const space = last.indexOf(" ");
  const flags = [...parts, space < 0 ? last : last.slice(0, space)];
  const metavar = space < 0 ? undefined : last.slice(space + 1);
  const options = metavar === undefined ? undefined : choices.exec(metavar)?.[1]?.split(",");
  return {
    flags,
    ...(metavar === undefined ? {} : { metavar }),
    ...(options === undefined ? {} : { choices: options }),
    description,
  };
}

export function parseHelp(help: string): { usage: string; arguments: Entry[]; options: Entry[] } {
  const usage: string[] = [];
  const found = { arguments: [] as Entry[], options: [] as Entry[] };
  let positional = false;
  let current: Entry | undefined;
  for (const line of help.split("\n")) {
    const indent = line.length - line.trimStart().length;
    if (line.trim() === "") current = undefined;
    else if (indent === 0) {
      positional = line.startsWith("positional");
      if (line.startsWith("usage:")) usage.push(line);
      current = undefined;
    } else if (indent === 2) {
      const [spec = "", ...rest] = line.trim().split(gap);
      current = entry(spec, rest.join(" "), positional);
      if (positional || spec.startsWith("-"))
        found[positional ? "arguments" : "options"].push(current);
      else current = undefined;
    } else if (current !== undefined) {
      current.description = `${current.description} ${line.trim()}`.trim();
    }
  }
  return { usage: usage.join("\n"), ...found };
}

export async function describe(name: string, send: Send): Promise<Record<string, unknown>> {
  const op = Object.hasOwn(ops, name) ? ops[name] : undefined;
  const command = op?.command ?? name;
  if (!commandName.test(command))
    throw new ToolInputError("action: pass name as an op or CLI command");
  const reply = await send({
    jsonrpc: "2.0",
    id: 1,
    method: "query",
    params: { command, argv: ["--help"] },
  });
  const result = record(reply) ? reply.result : undefined;
  if (!record(result) || typeof result.stdout !== "string")
    throw new ToolInputError(
      `action: ${command} is not a CLI command; run orch.py --help for the list`,
    );
  return {
    command,
    ...parseHelp(result.stdout),
    ...(op === undefined ? {} : { inline: op.flags, positional: op.positional }),
  };
}
