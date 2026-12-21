import { describe } from "./describe.ts";
import { readGuide } from "./guides.ts";
import { ToolInputError } from "./ops.ts";
import { readOutput } from "./output.ts";
import type { Send } from "./tools.ts";

export const localOps = {
  describe: ["name"],
  guide: ["topic", "name"],
  output: ["sha256", "view", "offset"],
} as const;

type LocalName = keyof typeof localOps;
export const isLocal = (name: unknown): name is LocalName =>
  typeof name === "string" && Object.hasOwn(localOps, name);

export interface LocalDeps {
  send: Send;
  byteBudget: number;
  outputDir: string;
}

function need(args: Record<string, unknown>, key: string): string {
  const value = args[key];
  if (typeof value !== "string" || value === "") throw new ToolInputError(`action: pass ${key}`);
  return value;
}

function optional<T>(args: Record<string, unknown>, key: string, type: string, fallback: T): T {
  const value = args[key];
  if (value === undefined) return fallback;
  if (typeof value !== type) throw new ToolInputError(`action: pass ${key} as a ${type}`);
  return value as T;
}

export async function runLocal(
  name: LocalName,
  args: Record<string, unknown>,
  deps: LocalDeps,
): Promise<Record<string, unknown>> {
  const unknown = Object.keys(args).filter(
    (key) => key !== "op" && !(localOps[name] as readonly string[]).includes(key),
  );
  if (unknown.length > 0)
    throw new ToolInputError(
      `action: ${name} does not take ${unknown.join(", ")}; allowed: ${localOps[name].join(", ")}`,
    );
  if (name === "describe")
    return {
      op: name,
      status: 0,
      text: `describe ${need(args, "name")}`,
      output: await describe(need(args, "name"), deps.send),
    };
  if (name === "guide") {
    const card = optional<string | undefined>(args, "name", "string", undefined);
    return { op: name, status: 0, stdout: readGuide(need(args, "topic"), card) };
  }
  const offset = optional(args, "offset", "number", 0);
  const view = optional(args, "view", "string", "text");
  return {
    op: name,
    status: 0,
    ...readOutput(deps.outputDir, need(args, "sha256"), view, offset, deps.byteBudget),
  };
}
