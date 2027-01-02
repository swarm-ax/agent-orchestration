import { join, resolve } from "node:path";

import { readRegularFile } from "../../regular-file.ts";
import type { Git } from "../review/entry.ts";
import { Defer } from "../review/report-text.ts";
import { PyValueError } from "./forge/errors.ts";
import { INPUTS_CHANGED } from "./stop.ts";

function read(path: string): string | undefined {
  try {
    return readRegularFile(path, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "";
    if (["ENOENT", "ENOTDIR", "EISDIR"].includes(code)) return undefined;
    throw new Defer(INPUTS_CHANGED);
  }
}

function tip(dir: string, ref: string, depth = 0): string | undefined {
  const loose = read(join(dir, ref))?.trim();
  if (loose?.startsWith("ref: ") === true && depth < 8) return tip(dir, loose.slice(5), depth + 1);
  if (loose !== undefined) return loose;
  const packed = read(join(dir, "packed-refs"))?.split("\n");
  return packed?.find((line) => line.endsWith(" " + ref))?.split(" ")[0];
}

/** Preserve the plan's existing veto on representation changes (including a new tag).
 * A match here proves nothing about Git's resolution. */
export function watchRef(git: Git, root: string, ref: string): () => boolean {
  const common = git(["rev-parse", "--git-common-dir"]);
  if (common.code !== 0) throw new Defer(INPUTS_CHANGED);
  const dir = resolve(root, common.text.trim());
  const before = tip(dir, ref);
  return () => {
    if (tip(dir, ref) !== before)
      throw new PyValueError(`${ref} changed before writing the landing receipt`);
    return true;
  };
}
