// Where the select host's read of the ledger ended, and the rows appended since. A `select` reads
// the whole ledger once; under the reviews lock it reads only those rows. Read only.
import { isUtf8 } from "node:buffer";
import {
  closeSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statSync,
} from "node:fs";
import { dirname, join } from "node:path";

import { pyStrip } from "../commands-dispatch/pycompat.ts";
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

/** A file's bytes; else what stands at `path`, so that one kind turning into another shows. */
function textOf(path: string): string {
  try {
    const entry = lstatSync(path, { throwIfNoEntry: false });
    if (entry === undefined) return "absent";
    const plain = statSync(path, { throwIfNoEntry: false })?.isFile() === true;
    if (plain) return `file ${readFileSync(path).toString("latin1")}`;
    return entry.isSymbolicLink() ? "link" : "not a file";
  } catch {
    return "unreadable";
  }
}

/** Every plan by name and text: a pause is written into one. */
function plansOf(folder: string): string[] {
  try {
    const names = readdirSync(folder).filter((name) => name.endsWith(".md"));
    return names.sort().map((name) => `${name} ${textOf(join(folder, name))}`);
  } catch {
    return [textOf(folder)];
  }
}

/** What a `select` read besides the ledger: the assets, the local catalog and plans beside them, and
 * each checkout's policy and git state. */
export function inputsOf(
  assetsPath: string,
  roots: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
): string {
  const home = dirname(assetsPath);
  const seen = [textOf(assetsPath), textOf(join(home, "catalog.local.yaml"))];
  seen.push(...plansOf(join(home, "plans")));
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
    // A row appended to an unended line makes one line that Python cannot read.
    const last = Buffer.alloc(1);
    if (mark.size > 0 && (readSync(fd, last, 0, 1, mark.size - 1) !== 1 || last[0] !== 10))
      deferNow("ledger row needs Python");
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
    if (pyStrip(line) === "") continue;
    const value = parseJson(line);
    if (value === undefined) deferNow("ledger row needs Python");
    if (value !== null && typeof value === "object" && !Array.isArray(value))
      rows.push(value as Row);
    else deferNow("ledger row needs Python");
  }
  return rows;
}
