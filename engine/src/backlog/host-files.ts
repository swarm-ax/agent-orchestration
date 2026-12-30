import { lstatSync, readdirSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";

import { deferNow } from "../commands/shared/result.ts";
import { isAbsent } from "../commands/shared/sandbox.ts";
import { RETAINED } from "../host/ledger.ts";
import { pythonRegex } from "../parity/regex.ts";
import { readRegularFile } from "../regular-file.ts";
import { segmentReader } from "./ledger-segments.ts";
import { readBacklogLedger } from "./ledger-source.ts";
import { strictUtf8 } from "./source-json.ts";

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

function plain(path: string) {
  const info = lstatSync(path, { bigint: true });
  if (!info.isFile() || info.size > RETAINED) deferNow("backlog file needs Python");
  return info;
}

export function optional(path: string): Uint8Array | undefined {
  if (isAbsent(path)) return undefined;
  plain(path);
  return readRegularFile(path);
}

export function assetsText(path: string): string {
  const bytes = optional(path);
  return bytes === undefined ? "" : strictUtf8(bytes);
}

/** The backlog's rows, streamed, so the read is bounded by what is kept and not by file size. */
export function backlogRows(
  path: string,
  env: Env = process.env,
): ReturnType<typeof readBacklogLedger> {
  const base = basename(path);
  if (!isAbsent(path + ".order") || !isAbsent(path + ".usage.jsonl"))
    deferNow("ledger requires the ordered two-stream reader");
  const reader = segmentReader(path, env);
  const rows = readBacklogLedger({
    inventory: () => {
      reader.restart();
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
    read: (suffix) => {
      plain(path + suffix);
      return readRegularFile(path + suffix);
    },
    lines: reader.lines,
  });
  reader.save();
  return rows;
}
