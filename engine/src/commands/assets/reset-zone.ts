import { spawnSync } from "node:child_process";
import { statSync } from "node:fs";

import { pythonRegex } from "../../parity/regex.ts";
import { readRegularFile } from "../../regular-file.ts";
import { deferNow } from "../shared/result.ts";

export type Zone = (ms: number) => number;
const KEY = pythonRegex(String.raw`^[A-Za-z0-9_+.-]+(?:/[A-Za-z0-9_+.-]+)*\Z`);
const OFFSET = pythonRegex(String.raw`^([+-])([0-9]{2})([0-9]{2})\Z`);

function offsetAt(zone: string, seconds: number): number {
  const args =
    process.platform === "darwin" ? ["-r", String(seconds), "+%z"] : ["-d", `@${seconds}`, "+%z"];
  const result = spawnSync("date", args, {
    encoding: "utf8",
    timeout: 2000,
    env: { TZ: zone, LC_ALL: "C", PATH: "/usr/bin:/bin" },
  });
  const offset = result.status === 0 ? OFFSET.exec(result.stdout.trim()) : null;
  if (!offset) deferNow("reset zone offset needs Python");
  return (offset[1] === "-" ? -1 : 1) * (Number(offset[2]) * 60 + Number(offset[3]));
}

/** Python takes a ZoneInfo key here. Numeric offsets belong to the ISO timestamp itself. */
export function resetZone(value: unknown): Zone | undefined {
  if (value === "UTC" || value === "Etc/UTC" || value === "GMT") return () => 0;
  if (typeof value !== "string" || !KEY.test(value)) return undefined;
  if (value.split("/").some((part) => part === "." || part === "..")) return undefined;
  const path = `/usr/share/zoneinfo/${value}`;
  const info = statSync(path, { throwIfNoEntry: false });
  if (!info) {
    if (!statSync("/usr/share/zoneinfo/UTC", { throwIfNoEntry: false }))
      deferNow("reset zone database unavailable");
    return undefined;
  }
  if (!info.isFile() || readRegularFile(path).toString("ascii", 0, 4) !== "TZif") return undefined;
  const cache = new Map<number, number>();
  return (ms) => {
    const seconds = Math.floor(ms / 1000);
    const known = cache.get(seconds);
    if (known !== undefined) return known;
    const offset = offsetAt(value, seconds);
    cache.set(seconds, offset);
    return offset;
  };
}
