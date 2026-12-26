// The text of an `--observed` value: a small file, or standard input for `-`.
import { fromCwd, readBounded, textOf } from "../commands/ops/files.ts";
import { readStdin } from "../stdin-handover.ts";
import { isAscii } from "./pycompat.ts";
import { deferNow } from "./result.ts";

const LIMIT = 256 * 1024;

/** Python decodes standard input by the locale; every encoding it uses there agrees on ASCII. */
function stdinText(): string {
  const data = readStdin(LIMIT)?.toString("latin1");
  return data !== undefined && isAscii(data)
    ? data
    : deferNow("observed settings need Python: standard input");
}

export function observedText(path: string, cwd: string): string {
  if (path === "-") return stdinText();
  if (path.startsWith("~") || path.includes("\0")) deferNow("observed or resumed");
  return textOf(readBounded(fromCwd(cwd, path), LIMIT), LIMIT) ?? deferNow("observed or resumed");
}
