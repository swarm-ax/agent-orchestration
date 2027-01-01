// Reads a ref as `git rev-parse` does, by file reads alone, so that it can run under the writer locks.
// What the rules of its files backend do not cover is refused, never resolved.
import * as fs from "node:fs";
import { join } from "node:path";

import { pythonRegex } from "../../parity/regex.ts";
import { deferNow } from "../shared/result.ts";
import { packedRefs } from "./git-config-watch.ts";
import { gitDirs, lstat, plainRef, watchAbsent, watchDir } from "./git-watch.ts";
import { createReadJournal, type ReadJournal } from "./read-journal.ts";

// `SYMREF_MAXDEPTH`: the refs Git reads, the first one included.
const MAX_REFS = 5;
// A large repository's packed refs pass the journal's default limit.
const MAX_PACKED_REFS_BYTES = 256 * 1024 * 1024;
const TIP = pythonRegex(String.raw`^([0-9a-fA-F]{40}(?:[0-9a-fA-F]{24})?)(?:[ \t\r\n]|\Z)`);
const SYMBOLIC = pythonRegex(String.raw`^ref:[ \t\r\n]*([^ \t\r\n]+)[ \t\r\n]*\Z`);
const PSEUDO = pythonRegex(String.raw`^[A-Z_]+\Z`);
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const unsupported = (): never => deferNow("unsupported or changed Git checkout");

/** The loose file of a ref. It is absent, and Git reads the packed refs, when the path or a directory
 * of it is missing or the path is a directory. A link to `refs/...` is a symbolic ref. */
function looseRef(journal: ReadJournal, base: string, ref: string): string | undefined {
  const parts = ref.split("/");
  const leaf = parts.pop() ?? unsupported();
  let dir = base;
  for (const part of parts) {
    dir = join(dir, part);
    if (lstat(dir) === null) {
      watchAbsent(journal, dir);
      return undefined;
    }
    if (!fs.existsSync(dir) && journal.readFile(dir).kind === "dangling") return undefined;
    watchDir(journal, dir, true);
  }
  const path = join(dir, leaf);
  if (lstat(path)?.isDirectory() === true) {
    watchDir(journal, path);
    return undefined;
  }
  const read = journal.readFile(path);
  if (read.kind === "absent") return undefined;
  const link = read.kind === "dangling" ? read.link : read.symlink ? fs.readlinkSync(path) : "";
  if (link.startsWith("refs/") && plainRef(link)) return "ref: " + link;
  return read.kind === "file" ? utf8.decode(read.bytes) : unsupported();
}

function resolve(journal: ReadJournal, root: string, ref: string): string | undefined {
  const [gitDir, common] = gitDirs(journal, fs.realpathSync.native(root));
  let name = ref;
  for (let read = 0; read < MAX_REFS; read++) {
    const pseudo = PSEUDO.test(name);
    if (!pseudo && !plainRef(name)) unsupported();
    const text = looseRef(journal, pseudo ? gitDir : common, name);
    if (text === undefined) {
      const packed = journal.readFile(join(common, "packed-refs"));
      const bytes = packed.kind === "file" ? packed.bytes : undefined;
      return packedRefs(bytes, new Set([name]), true).get(name);
    }
    const tip = TIP.exec(text)?.[1];
    if (tip !== undefined) return tip.toLowerCase();
    name = SYMBOLIC.exec(text)?.[1] ?? unsupported();
  }
  return unsupported();
}

/** The value of the ref, if any. Whether the object exists is left to Git. */
export function trackingRef(root: string, ref: string): string | undefined {
  const journal = createReadJournal({ maxFileBytes: MAX_PACKED_REFS_BYTES });
  const tip = resolve(journal, root, ref);
  return journal.verify() ? tip : unsupported();
}
