// `work_hold(ref=...)` in orch_pause.py, for the one answer it needs: no plan holds this ref. Any plan
// that could hold it, or that Python would report as unreadable, defers.
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import { planFile, plansEntries } from "../commands/board/sandbox.ts";
import { isAbsent } from "../commands/shared/sandbox.ts";
import { pythonRegex } from "../parity/regex.ts";
import { pauseView } from "../plan-catalog/pauses.ts";
import { pyStrip } from "./pycompat.ts";
import { deferNow } from "./result.ts";

const MARKER = "<!-- orch:paused ";
const LAST_NUMBER = pythonRegex(String.raw`([0-9]+)[^0-9]*\Z`);
const NOT_DIGITS = pythonRegex(String.raw`[^0-9]+`);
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

/**
 * A record applies to a ref only through a row label, the plan's name or a child thread, and every
 * label that equals the ref holds its last number whole (or, without one, the whole ref). A paused plan
 * whose text and name lack that cannot hold it.
 */
export function requireNoRefPause(folder: string, ref: string): void {
  const number = LAST_NUMBER.exec(ref)?.[1];
  const needle = pyStrip(ref).toLowerCase();
  const mentioned = (text: string): boolean =>
    number === undefined ? text.includes(needle) : text.split(NOT_DIGITS).includes(number);
  for (const name of plansEntries(folder)?.filter(planFile) ?? []) {
    const path = join(folder, name);
    const text = planText(path);
    if (text === undefined || !text.includes(MARKER)) continue;
    let paused: boolean;
    try {
      paused = pauseView(text).keys.length > 0;
    } catch {
      return deferNow("invalid pause record");
    }
    if (!paused) continue;
    const slug = name.slice(0, -".md".length);
    if (!isAbsent(join(folder, slug + ".threads.json")))
      deferNow("a paused plan has child threads");
    if (mentioned(`${slug}\n${text}`.toLowerCase())) deferNow("a paused plan may hold the ref");
  }
}
