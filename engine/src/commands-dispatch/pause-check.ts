// `work_hold(ref=...)` in orch_pause.py, for the one answer it needs: no plan holds any ref. Which
// refs a pause record covers is Python's: a paused or unreadable plan defers.
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import { planFile, plansEntries } from "../commands/board/sandbox.ts";
import { pauseView } from "../plan-catalog/pauses.ts";
import { deferNow } from "./result.ts";

const MARKER = "<!-- orch:paused ";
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

export function requireNoPause(folder: string): void {
  for (const name of plansEntries(folder)?.filter(planFile) ?? []) {
    const text = planText(join(folder, name));
    if (text === undefined || !text.includes(MARKER)) continue;
    let paused: boolean;
    try {
      paused = pauseView(text).keys.length > 0;
    } catch {
      return deferNow("invalid pause record");
    }
    if (paused) deferNow("a plan is paused");
  }
}
