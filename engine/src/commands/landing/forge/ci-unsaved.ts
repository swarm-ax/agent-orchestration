// The advisories a command printed before it could answer. A later step can still leave the call to
// Python, which prints an advisory only while the cache lacks it. So a report only reads the cache, and
// `saveCiAdvisories` writes it once the command has answered.
import { accessSync, constants } from "node:fs";
import { dirname } from "node:path";

import { refreshCache, savesNoCache } from "../../../slice-router/wrote.ts";
import { PyOSError } from "./errors.ts";
import { peekFileLocked } from "./node-locks.ts";
import { pyJsonLoads } from "./py-json.ts";
import type { PyJson } from "./py-json.ts";
import type { Locks, StateFiles } from "./state-files.ts";

export interface UnsavedCi {
  /** What each cache will hold, for a second report of the same command. */
  readonly texts: Map<string, string>;
  readonly saves: (() => void)[];
}

type Ports = { readonly files: StateFiles; readonly locks: Locks };
/** Files and a lock that read as the command would at its end, and keep what it would write. */
export function ahead({ files, locks }: Ports, { texts }: UnsavedCi): Ports {
  const readJson = (path: string): PyJson => {
    const text = texts.get(path);
    return text === undefined ? files.readJson(path) : pyJsonLoads(text);
  };
  const atomicText = (path: string, text: string): void => {
    try {
      accessSync(dirname(path), constants.W_OK | constants.X_OK);
    } catch (error) {
      throw new PyOSError(String(error));
    }
    texts.set(path, text);
  };
  return { files: { ...files, readJson, atomicText }, locks: { ...locks, lock: peekFileLocked } };
}

/** Saves what the reports of an answered command left. A cache that cannot be saved only repeats an
 * advisory, so no fault of it may replace the answer. */
export function saveCiAdvisories({ saves }: UnsavedCi): void {
  if (savesNoCache()) return;
  for (const save of saves)
    try {
      refreshCache(save);
    } catch {
      // The next landing prints the advisory again.
    }
}
