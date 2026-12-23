import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { pythonRegex } from "../../parity/regex.ts";

const INLINE = pythonRegex(String.raw`\x60([^\x60\n]+)\x60`, "g");
const AFTER_CLI = pythonRegex(String.raw`orch(?:\.py)? +([a-z][a-z-]*)(.*)`);
const BARE = pythonRegex(String.raw`^([a-z][a-z-]*)( .*--[a-z].*)`);
const FLAG = pythonRegex(String.raw`--[a-z][a-z-]*`, "g");
const SUBCOMMANDS: Record<string, readonly string[]> = {
  item: ["ready", "sync", "handoff", "lifecycle"],
  plan: ["close", "reopen"],
};

/** The inline code spans and the fenced `orch.py` lines of one document. */
function spans(text: string): string[] {
  const found: string[] = [];
  let fenced = false;
  for (const line of text.split("\n")) {
    if (line.trimStart().startsWith("```")) fenced = !fenced;
    else if (fenced) found.push(line);
    else for (const match of line.matchAll(INLINE)) found.push(match[1] ?? "");
  }
  return found;
}

/**
 * Every `[command, flag or subcommand]` (`""` for the command alone) that SKILL.md and the
 * references name, either after `orch.py` or as a span that starts with a `listed` command.
 */
export function documentedForms(
  skill: string,
  listed: ReadonlySet<string | undefined>,
): [string, string][] {
  const references = join(skill, "references");
  const files = readdirSync(references)
    .filter((name) => name.endsWith(".md") && !name.startsWith("changelog"))
    .map((name) => join(references, name));
  const found = new Map<string, [string, string]>();
  for (const file of [join(skill, "SKILL.md"), ...files])
    for (const span of spans(readFileSync(file, "utf8"))) {
      const bare = BARE.exec(span);
      const match = AFTER_CLI.exec(span) ?? (listed.has(bare?.[1]) ? bare : null);
      const [, command = "", rest = ""] = match ?? [];
      if (command === "") continue;
      const words = [...rest.matchAll(FLAG)].map((flag) => flag[0]);
      const sub = rest.trim().split(" ")[0] ?? "";
      if (SUBCOMMANDS[command]?.includes(sub) === true) words.push(sub);
      for (const word of ["", ...words]) found.set(`${command} ${word}`, [command, word]);
    }
  return [...found.values()];
}
