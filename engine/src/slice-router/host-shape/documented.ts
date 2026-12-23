import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { pythonRegex } from "../../parity/regex.ts";

const INLINE = pythonRegex(String.raw`\x60([^\x60\n]+)\x60`, "g");
const AFTER_CLI = pythonRegex(String.raw`orch(?:\.py)? +([a-z][a-z-]*)(.*)`);
const BARE = pythonRegex(String.raw`^([a-z][a-z-]*)( .*--[a-z].*)`);
/** Flags whose value picks a different behaviour: the value is part of the form. */
const SELECTORS = new Set(["--role", "--from", "--event", "--kind", "--phase"]);
const VALUE = pythonRegex(String.raw`^[a-z0-9-]+$`);
const LONG = pythonRegex(String.raw`^--[a-z]`);
const OPTIONAL = pythonRegex(String.raw`\[[^\]]*\]`, "g");
const NEXT_COMMAND = pythonRegex(String.raw` && | #`);
const BLANK = pythonRegex(String.raw`[ \t]+`);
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

/** Each word of a form: its long flags, the literal values of the selecting ones, and the rest. */
export function formWords(args: readonly string[]): string[] {
  return args.flatMap((word, index) => {
    const value = args[index + 1] ?? "";
    return SELECTORS.has(word) && VALUE.test(value) ? [word, `${word} ${value}`] : [word];
  });
}

/**
 * Every command SKILL.md or a reference names, either after `orch.py` or as a span that starts with
 * a `listed` command, with the flags, selector values and subcommand that one mention combines.
 * `[optional]` parts and placeholder values are left out.
 */
export function documentedForms(
  skill: string,
  listed: ReadonlySet<string | undefined>,
): [string, ...string[]][] {
  const references = join(skill, "references");
  const files = readdirSync(references)
    .filter((name) => name.endsWith(".md") && !name.startsWith("changelog"))
    .map((name) => join(references, name));
  const found = new Map<string, [string, ...string[]]>();
  for (const file of [join(skill, "SKILL.md"), ...files])
    for (const span of spans(readFileSync(file, "utf8").replaceAll("\\\n", " "))) {
      const bare = BARE.exec(span);
      const match = AFTER_CLI.exec(span) ?? (listed.has(bare?.[1]) ? bare : null);
      const [, command = "", rest = ""] = match ?? [];
      if (command === "") continue;
      const [used = ""] = rest.replaceAll(OPTIONAL, "").split(NEXT_COMMAND);
      const parts = used.trim().split(BLANK);
      const words = formWords(parts).filter((word) => LONG.test(word));
      const [sub = ""] = parts;
      if (SUBCOMMANDS[command]?.includes(sub) === true) words.push(sub);
      found.set([command, ...words].join(" "), [command, ...words]);
    }
  return [...found.values()];
}
