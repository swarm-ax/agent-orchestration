import { skillFile } from "../../skill-dir.ts";
import { shellQuote } from "../../supervision/text.ts";

/** Quote only the command words, never the message or data surrounding them. */
export function orchCommand(
  explicit: string | undefined,
  words: readonly string[],
  python?: NodeJS.ProcessEnv,
): string {
  const start =
    python === undefined ? ["orch.py"] : ["python3", skillFile("scripts/orch.py", python)];
  if (explicit !== undefined) {
    if (explicit.startsWith("-")) start.push("--harness=" + explicit);
    else start.push("--harness", explicit);
  }
  return [...start, ...words].map(shellQuote).join(" ");
}
