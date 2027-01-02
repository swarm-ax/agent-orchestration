import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
} from "node:fs";
import { basename, dirname, resolve } from "node:path";

import { readCacheBytes } from "../commands/plans/forge-file.ts";
import { deferNow } from "../commands/shared/result.ts";
import { isAbsent } from "../commands/shared/sandbox.ts";
import { RETAINED } from "../host/ledger.ts";
import { pythonRegex } from "../parity/regex.ts";
import { segmentReader, type Saves } from "./ledger-segments.ts";
import { readBacklogLedger } from "./ledger-source.ts";
import { strictUtf8 } from "./source-json.ts";

export type { Saves };

const segment = pythonRegex(
  String.raw`^\.(?:archive-[0-9]{16}|rollup(?:-[0-9]{16})?|order|usage\.jsonl)\Z`,
);
type Env = Readonly<Record<string, string | undefined>>;
const oddPath = pythonRegex(String.raw`(?:^~|(?:^|/)\.\.(?:/|\Z)|[\x00-\x1f\x7f])`);
export function absolute(cwd: string, path: string): string {
  if (path === "" || (path !== "/" && path.endsWith("/")) || oddPath.test(path))
    deferNow("backlog path needs Python");
  return resolve(cwd, path);
}

function names(path: string): string[] {
  if (isAbsent(path)) return [];
  const info = lstatSync(path);
  if (!info.isDirectory() || (info.mode & 0o444) === 0) deferNow("backlog directory is unreadable");
  return readdirSync(path);
}

const NO_WAIT = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

/**
 * A plain file of at most `limit` bytes, checked on the descriptor that is read: a link or a FIFO
 * put in its place is neither followed nor waited for.
 */
function bounded(path: string, limit: number): Uint8Array {
  let fd: number;
  try {
    fd = openSync(path, NO_WAIT);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (
      code === "ELOOP" ||
      code === "ENXIO" ||
      code === "EACCES" ||
      code === "EPERM" ||
      code === "EISDIR"
    )
      deferNow("backlog file needs Python");
    throw error;
  }
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > limit) deferNow("backlog file needs Python");
    // One byte more than declared: a pseudo-file says it is empty and still has content.
    const bytes = Buffer.alloc(info.size + 1);
    let got = 0;
    for (let read = 1; read > 0 && got < bytes.length; got += read)
      read = readSync(fd, bytes, got, bytes.length - got, null);
    if (got > info.size) deferNow("backlog file needs Python");
    return bytes.subarray(0, got);
  } finally {
    closeSync(fd);
  }
}

export function optional(path: string): Uint8Array | undefined {
  return isAbsent(path) ? undefined : bounded(path, RETAINED);
}

/** `.forge-states.json` bytes via the shared cache-file classification, bounded to `RETAINED`. */
export function forgeCacheBytes(path: string): Uint8Array | undefined {
  return readCacheBytes(path, RETAINED);
}

export function assetsText(path: string): string {
  const bytes = optional(path);
  return bytes === undefined ? "" : strictUtf8(bytes);
}

/** The backlog's rows, streamed, so the read is bounded by what is kept and not by file size. */
export function backlogRows(
  path: string,
  env: Env,
  saves: Saves,
): ReturnType<typeof readBacklogLedger> {
  const base = basename(path);
  if (!isAbsent(path + ".order") || !isAbsent(path + ".usage.jsonl"))
    deferNow("ledger requires the ordered two-stream reader");
  const reader = segmentReader(path, env);
  const rows = readBacklogLedger({
    inventory: () => {
      return names(dirname(path)).flatMap((name) => {
        if (!name.startsWith(base)) return [];
        const suffix = name.slice(base.length);
        if (suffix !== "" && !segment.test(suffix)) return [];
        const info = lstatSync(path + suffix, { bigint: true });
        if (!info.isFile()) deferNow("backlog file needs Python");
        return [
          {
            suffix,
            revision: `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`,
          },
        ];
      });
    },
    read: (suffix, limit = RETAINED) => bounded(path + suffix, limit),
    lines: reader.lines,
    restart: reader.restart,
  });
  saves.push(reader.save);
  return rows;
}
