// Where the select host's read of the ledger ended, and the rows appended since. A `select` reads
// the whole ledger once; under the reviews lock it reads only those rows. Read only.
import { isUtf8 } from "node:buffer";
import { closeSync, fstatSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { join } from "node:path";

import { git } from "../commands/ledger/log-repo.ts";
import { archivesOf } from "../commands/ledger/reader.ts";
import { parseJson } from "../commands/selection/io.ts";
import type { Row } from "../host/ledger.ts";
import { deferNow } from "./types.ts";

const POLICIES = ["AGENTS.md", ".agents/orchestration.md"];
const GIT_STATE: ReadonlyArray<readonly string[]> = [
  ["rev-parse", "HEAD"],
  ["symbolic-ref", "-q", "HEAD"],
  ["for-each-ref", "--format=%(refname) %(objectname) %(symref)"],
  ["config", "--list"],
];

function textOf(path: string): string {
  try {
    const plain = statSync(path, { throwIfNoEntry: false })?.isFile() === true;
    return plain ? readFileSync(path).toString("latin1") : "absent";
  } catch {
    return "unreadable";
  }
}

/** What a `select` read besides the ledger: the assets, and each checkout's policy and git state. */
export function inputsOf(
  assetsPath: string,
  roots: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
): string {
  const seen = [textOf(assetsPath)];
  for (const root of roots) {
    for (const name of POLICIES) seen.push(textOf(join(root, name)));
    for (const args of GIT_STATE) seen.push(git({ cwd: root, env }, [...args]).stdout);
  }
  return JSON.stringify(seen);
}

export type Mark = {
  /** The archive names, so a rotation shows. */
  archives: string;
  /** `0` without an active file. */
  ino: number;
  dev: number;
  size: number;
};

const archived = (ledger: string): string => archivesOf(ledger).join("\n");

/** Taken before the read, so that a row appended during it is read again, never missed. */
export function markOf(ledger: string): Mark {
  const found = statSync(ledger, { throwIfNoEntry: false });
  if (found === undefined) return { archives: "", ino: 0, dev: 0, size: 0 };
  // Field by field: the native binary does not destructure `Stats`.
  return { archives: archived(ledger), ino: found.ino, dev: found.dev, size: found.size };
}

/** The bytes after `mark` in the active file that was marked. */
function appended(ledger: string, mark: Mark): Buffer {
  const fd = openSync(ledger, "r");
  try {
    const now = fstatSync(fd);
    const marked = mark.ino === 0 || (now.ino === mark.ino && now.dev === mark.dev);
    if (!marked || now.size < mark.size || archived(ledger) !== mark.archives)
      deferNow("the ledger rotated meanwhile");
    const found = Buffer.alloc(now.size - mark.size);
    if (readSync(fd, found, 0, found.length, mark.size) !== found.length)
      deferNow("the ledger rotated meanwhile");
    return found;
  } finally {
    closeSync(fd);
  }
}

/** The object rows appended since `mark`; a line still being written defers. */
export function rowsSince(ledger: string, mark: Mark): Row[] {
  if (statSync(ledger, { throwIfNoEntry: false }) === undefined) {
    if (mark.ino !== 0) deferNow("the ledger rotated meanwhile");
    return [];
  }
  const found = appended(ledger, mark);
  const text = found.toString("utf8");
  const whole = found.length === 0 || text.endsWith("\n");
  if (!whole || !isUtf8(found) || text.includes("\r")) deferNow("ledger row needs Python");
  const rows: Row[] = [];
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    const value = parseJson(line);
    if (value === undefined) deferNow("ledger row needs Python");
    if (value !== null && typeof value === "object" && !Array.isArray(value))
      rows.push(value as Row);
    else deferNow("ledger row needs Python");
  }
  return rows;
}
