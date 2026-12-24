// `work_hold(ref=...)` in orch_pause.py, for the one answer it needs: no plan holds this ref. Python
// holds a pull request only through a record that spells its number, or through a row, which is one
// line, that spells it and is the record's: every doubt about that, and an unreadable plan, defers.
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";

import { planFile, plansEntries } from "../commands/board/sandbox.ts";
import { scanPlan } from "../commands/plans/plan-file.ts";
import { itemsLayout } from "../commands/plans/table.ts";
import { pythonRegex } from "../parity/regex.ts";
import { pauseView } from "../plan-catalog/pauses.ts";
import { deferNow } from "./result.ts";
import { PULL } from "./verdict-subject.ts";

const MARKER = "<!-- orch:paused ";
const TRAILING = pythonRegex(String.raw`0*([1-9][0-9]*)\Z`);
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** The plan's text, as `open` follows links; `undefined` when a link leads nowhere. */
function planText(path: string): string | undefined {
  try {
    const info = statSync(path, { throwIfNoEntry: false });
    if (info === undefined) return undefined;
    if (!info.isFile()) return deferNow("plan is not a plain file");
    return utf8.decode(readFileSync(path));
  } catch {
    return deferNow("plan is not readable UTF-8");
  }
}

/** Whether the paused plan at `path` could hold the pull request `number`. */
function mayHold(path: string, text: string, keys: readonly string[], number: string): boolean {
  try {
    itemsLayout(scanPlan(realpathSync.native(path)));
  } catch {
    return true;
  }
  if (existsSync(`${path.slice(0, -".md".length)}.threads.json`)) return true;
  const spells = (value: string): RegExp => pythonRegex(String.raw`(?<![0-9])0*${value}(?![0-9])`);
  const spelled = spells(number);
  if (keys.some((key) => spelled.test(key))) return true;
  const rows = text.split("\n").filter((line) => !line.startsWith(MARKER) && spelled.test(line));
  return keys.some((key) => {
    // A row carries a ref record when it spells the record's number too.
    const other = key.startsWith("ref ") ? TRAILING.exec(key)?.[1] : undefined;
    return other === undefined ? rows.length > 0 : rows.some((row) => spells(other).test(row));
  });
}

export function requireNoPause(folder: string, ref: string): void {
  const number = PULL.exec(ref)?.[2];
  for (const name of plansEntries(folder)?.filter(planFile) ?? []) {
    const path = join(folder, name);
    const text = planText(path);
    if (text === undefined || !text.includes(MARKER)) continue;
    let keys: string[];
    try {
      keys = pauseView(text).keys;
    } catch {
      return deferNow("invalid pause record");
    }
    if (keys.length === 0) continue;
    if (number === undefined || mayHold(path, text, keys, number))
      deferNow("a plan may pause this ref");
  }
}
