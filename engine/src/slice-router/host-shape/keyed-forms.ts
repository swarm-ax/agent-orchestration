import { parseKeyedArgs } from "../../commands/rpc-key-args.ts";
import { Deferral } from "../../commands/shared/result.ts";
import { keyedCommands } from "../../rpc-idempotency.ts";
import manifest from "./must-answer.json" with { type: "json" };

/** The manifest also covers direct CLI forms that the keyed worker defers. */
export function keyedForms(
  box: string,
  shas: { base: string; head: string },
  env: NodeJS.ProcessEnv,
): { command: string; argv: string[]; label: string }[] {
  const forms: { command: string; argv: string[]; label: string }[] = [];
  for (const row of manifest) {
    const [command = "", ...args] = row.args;
    if (row.retired !== undefined || !keyedCommands.has(command)) continue;
    const argv = args.map((arg) =>
      arg.replaceAll("{box}", box).replaceAll("{base}", shas.base).replaceAll("{head}", shas.head),
    );
    try {
      const keyed = parseKeyedArgs(command, argv, env);
      if (keyed !== undefined)
        forms.push({ command, argv: keyed.clean, label: row.args.join(" ") });
    } catch (error) {
      if (!(error instanceof Deferral)) throw error;
    }
  }
  return forms;
}
