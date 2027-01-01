import { skillFile } from "../../skill-dir.ts";
import { shellQuote } from "../../supervision/text.ts";

/** Build a command for callers that need the exact argument boundaries of a retry. */
export function orchCommandWords(
  explicit: string | undefined,
  words: readonly string[],
  python?: NodeJS.ProcessEnv,
): string[] {
  const start =
    python === undefined ? ["orch.py"] : ["python3", skillFile("scripts/orch.py", python)];
  if (explicit !== undefined) {
    if (explicit.startsWith("-")) start.push("--harness=" + explicit);
    else start.push("--harness", explicit);
  }
  return [...start, ...words];
}

/** Quote only the command words, never the message or data surrounding them. */
export function orchCommand(...args: Parameters<typeof orchCommandWords>): string {
  return orchCommandWords(...args)
    .map(shellQuote)
    .join(" ");
}
