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
    const card = typeof args.name === "string" ? args.name : undefined;
    return { op: name, status: 0, stdout: readGuide(need(args, "topic"), card) };
  }
  const offset = typeof args.offset === "number" ? args.offset : 0;
  const view = typeof args.view === "string" ? args.view : "text";
  return {
    op: name,
    status: 0,
    ...readOutput(deps.outputDir, need(args, "sha256"), view, offset, deps.byteBudget),
  };
}
