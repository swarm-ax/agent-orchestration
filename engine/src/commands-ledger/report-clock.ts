import { closeSync, constants, fstatSync, openSync, readFileSync, realpathSync } from "node:fs";

import { offsetText, systemTableOffset } from "../commands/shared/caller-zone.ts";
import { pythonRegex } from "../parity/regex.ts";
import { deferNow } from "./types.ts";

type Caller = Readonly<Record<string, string | undefined>>;

const ZONEINFO = "/usr/share/zoneinfo";
const NAME = pythonRegex(String.raw`^[A-Za-z][A-Za-z0-9_+-]*(?:/[A-Za-z0-9_+-]+)*\Z`);
const BARE_NAME = pythonRegex(String.raw`^[A-Za-z_]+\Z`);

function zonePath({ TZ, TZDIR }: Caller): string | undefined {
  if (TZDIR !== undefined || (process.platform !== "linux" && process.platform !== "darwin"))
    return undefined;
  if (TZ === undefined) return "/etc/localtime";
  if (
    !NAME.test(TZ) ||
    TZ === "localtime" ||
    TZ === "posixrules" ||
    TZ.startsWith("right/") ||
    TZ.startsWith("posix/") ||
    (!TZ.includes("/") && !BARE_NAME.test(TZ))
  )
    return undefined;
  const root = realpathSync(ZONEINFO);
  const path = realpathSync(`${ZONEINFO}/${TZ}`);
  return path.startsWith(root + "/") ? path : undefined;
}

export function systemOffset(caller: Caller, at: Date): number | undefined {
  try {
    const path = zonePath(caller);
    if (path === undefined) return undefined;
    const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      if (!fstatSync(fd).isFile()) return undefined;
      return systemTableOffset(readFileSync(fd), Math.floor(at.getTime() / 1000));
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  }
}

/** Python resolves its local clock even before accepting a duplicate or an explicit --now. */
export function reportClock(caller: Caller, at: Date): string {
  const offset = systemOffset(caller, at);
  if (offset === undefined || offset % 60 !== 0 || Math.abs(offset) >= 86400)
    return deferNow("the time zone needs Python");
  const local = new Date(at.getTime() + offset * 1000);
  const year = local.getUTCFullYear();
  if (!(year >= 1 && year <= 9999)) return deferNow("the time zone needs Python");
  return local.toISOString().slice(0, 19) + offsetText(offset / 60);
}
