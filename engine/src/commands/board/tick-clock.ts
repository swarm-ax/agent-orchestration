import { spawnSync } from "node:child_process";

import { pythonRegex } from "../../parity/regex.ts";
import { resetZone } from "../assets/reset-zone.ts";
import { deferNow } from "../selection/types.ts";
import type { Parsed } from "./args.ts";
import { clock, type Time } from "./state.ts";

const DAY = pythonRegex(String.raw`^[0-9]{4}-[0-9]{2}-[0-9]{2}\Z`);

export function nudgeZone(value: unknown, vars: NodeJS.ProcessEnv): string | undefined {
  if (typeof value !== "string" || value === "UTC") return undefined;
  if (vars.PYTHONTZPATH !== undefined || vars.TZDIR !== undefined)
    return deferNow("configured time zone database needs Python");
  if (value === "local") return value;
  return resetZone(value) === undefined ? undefined : value;
}

/** Keep the timestamp used for elapsed time and change only the daily claim key. */
export function tickClock(parsed: Parsed, vars: NodeJS.ProcessEnv, zone: string): Time {
  const when = clock(parsed, vars);
  if (zone === "UTC") return when;
  const seconds = Math.floor(Date.parse(when.stamp) / 1000);
  const args =
    process.platform === "darwin"
      ? ["-r", String(seconds), "+%Y-%m-%d"]
      : ["-d", `@${seconds}`, "+%Y-%m-%d"];
  const tz = zone === "local" ? vars.TZ : zone;
  const date = spawnSync("date", args, {
    encoding: "utf8",
    timeout: 2000,
    env: { TZ: tz, TZDIR: vars.TZDIR, LC_ALL: "C", PATH: "/usr/bin:/bin" },
  });
  if (date.status !== 0) return deferNow("tick nudge day needs Python");
  const day = date.stdout.trim();
  if (!DAY.test(day) || day.startsWith("0000-")) return deferNow("tick nudge day needs Python");
  return { stamp: when.stamp, day };
}
