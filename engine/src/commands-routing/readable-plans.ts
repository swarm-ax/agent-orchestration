// Every plan of a folder as Python's `_read_plan` reads it, where one bad plan never hides another.
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";

import { planFile } from "../commands/board/sandbox.ts";
import { planOf } from "../commands/plans/plan-text.ts";
import { utf8 } from "../host/text.ts";
import { readRegularFile, statSync } from "../regular-file.ts";
import { deferNow } from "./types.ts";

// `errors="replace"`: other bytes than UTF-8 become U+FFFD.
const replacing = new TextDecoder("utf-8", { ignoreBOM: true });
// The path arrives as octal escapes. The dot keeps the newlines a substitution would strip.
const CAT =
  'p=$(printf "$1.") && p=${p%.} && { [ -f "$p" ] && true < "$p" || exit 3; } && exec /bin/cat < "$p"';
const UNREADABLE = 3;
const MAX_BYTES = 2 ** 30;

/** The path a text API opens for these bytes, or `undefined` when they are not UTF-8. */
function spelled(bytes: Buffer): string | undefined {
  try {
    return utf8.decode(bytes);
  } catch {
    return undefined;
  }
}

/**
 * The bytes of the regular file a raw path names, or `undefined` when it cannot be read. The native
 * filesystem API takes only text, which cannot spell some names, so the shell opens those files.
 */
function readRaw(path: Buffer): Buffer | undefined {
  const text = spelled(path);
  if (text !== undefined) {
    try {
      return statSync(text).isFile() ? readRegularFile(text) : undefined;
    } catch {
      return undefined;
    }
  }
  const octal = Array.from(path, (byte) => "\\" + byte.toString(8).padStart(3, "0")).join("");
  const result = spawnSync("/bin/sh", ["-c", CAT, "sh", octal], {
    env: { LC_ALL: "C" },
    maxBuffer: MAX_BYTES,
    stdio: ["ignore", "pipe", "ignore"],
  });
  if (result.status === UNREADABLE) return undefined;
  return result.status === 0
    ? result.stdout
    : deferNow("a plan name that is not UTF-8 needs Python");
}

/** The plans Python can open: it skips the others, and a folder it cannot list has none. */
export function readablePlans(folder: string): ReturnType<typeof planOf>[] {
  const plans: ReturnType<typeof planOf>[] = [];
  let names: Buffer[];
  try {
    names = readdirSync(folder, { encoding: "buffer" });
  } catch {
    return plans;
  }
  for (const name of names) {
    if (!planFile(name.toString("latin1"))) continue;
    const bytes = readRaw(Buffer.concat([Buffer.from(`${folder}/`), name]));
    if (bytes !== undefined) plans.push(planOf(replacing.decode(bytes)));
  }
  return plans;
}
