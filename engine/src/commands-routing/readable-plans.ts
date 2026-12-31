// Every plan of a folder as Python's `_read_plan` reads it, where one bad plan never hides another.
import { readdirSync } from "node:fs";

import { planFile } from "../commands/board/sandbox.ts";
import { planOf } from "../commands/plans/plan-text.ts";
import { readRegularFile, statSync } from "../regular-file.ts";

// `errors="replace"`: other bytes than UTF-8 become U+FFFD.
const utf8 = new TextDecoder("utf-8", { ignoreBOM: true });

/** The plans Python can open: it skips the others, and a folder it cannot list has none. */
export function readablePlans(folder: string): ReturnType<typeof planOf>[] {
  const plans: ReturnType<typeof planOf>[] = [];
  let names: string[];
  try {
    names = readdirSync(folder);
  } catch {
    return plans;
  }
  for (const name of names.filter(planFile)) {
    const path = `${folder}/${name}`;
    let text: string;
    try {
      if (!statSync(path).isFile()) continue;
      text = utf8.decode(readRegularFile(path));
    } catch {
      continue;
    }
    plans.push(planOf(text));
  }
  return plans;
}
