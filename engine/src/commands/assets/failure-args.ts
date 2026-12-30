import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

import { pythonRegex } from "../../parity/regex.ts";
import { flagStamp, localStamp } from "../ledger/clock.ts";
import { toplevel } from "../ledger/log-repo.ts";
import { readBounded, textOf } from "../ops/files.ts";
import { handoffText } from "../plans/handoff-text.ts";
import { finish, handled } from "../shared/result.ts";
export { parseArgs, safeFailureArgs, type Parsed } from "./failure-usage.ts";

export type FailureEnv = {
  cwd: string;
  assetsPath: string;
  env: Readonly<Record<string, string | undefined>>;
  skillVersion: string;
  now?: () => Date;
  durable?: boolean;
};

const PROMPTISH = pythonRegex(
  String.raw`\b(?:system |user |assistant )?prompt\s*[:=].*$|\b(?:system|user|assistant)\s*:\s.*$`,
  "ig",
);
const PATHISH = pythonRegex(
  String.raw`(?<![\w.-])(?:[A-Za-z]:[\\/]|\\\\|~[\\/]|\.\.?[\\/]|/)[^\s,;'"()<>]*|[^\s,;'"()<>]*\\[^\s,;'"()<>]*`,
  "g",
);
const REL_PATH = pythonRegex(String.raw`(?<![\w.-])[\w.-]+(?:/[\w.-]+)+`, "g");
const LINE_SPLIT = pythonRegex(String.raw`\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]`, "g");
const EDGE_SPACE = pythonRegex(String.raw`^\s+|\s+\Z`, "g");
const INVISIBLE = pythonRegex(
  String.raw`[\x00-\x1f\x7f-\x9f\u00ad\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff\ufffd]`,
);
const NON_SPACE_CZ = pythonRegex(String.raw`[\p{C}\p{Z}]`);

export function nowOf(
  raw: string | undefined,
  env: FailureEnv,
): { ts: string; ms: number; off: number } {
  const now = env.now?.() ?? new Date();
  let ts: string;
  if (raw !== undefined) ts = flagStamp(raw);
  else if (env.env.TZ === undefined || env.env.TZ === process.env.TZ) ts = localStamp(now);
  else {
    try {
      const parts = new Intl.DateTimeFormat("en-GB", {
        timeZone: env.env.TZ,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hourCycle: "h23",
      }).formatToParts(now);
      const value = (name: string) => Number(parts.find((part) => part.type === name)?.value);
      const [y, m, d, h, min, s] = [
        value("year"),
        value("month"),
        value("day"),
        value("hour"),
        value("minute"),
        value("second"),
      ];
      const off = Math.round(
        (Date.UTC(y, m - 1, d, h, min, s) - Math.floor(now.getTime() / 1000) * 1000) / 60000,
      );
      const pad = (n: number, width = 2) => String(n).padStart(width, "0");
      ts = `${pad(y, 4)}-${pad(m)}-${pad(d)}T${pad(h)}:${pad(min)}:${pad(s)}${off < 0 ? "-" : "+"}${pad(Math.floor(Math.abs(off) / 60))}:${pad(Math.abs(off) % 60)}`;
    } catch {
      return finish(
        handled(1, [
          "error: invalid time zone",
          "action: set TZ to a valid time zone and rerun failure",
        ]),
      );
    }
  }
  const tail = ts.slice(19);
  const off =
    tail === "Z"
      ? 0
      : (tail.startsWith("-") ? -1 : 1) *
        (Number(tail.slice(1, 3)) * 60 + Number(tail.slice(4, 6)));
  return { ts, ms: Date.parse(ts), off };
}

export function checkLocalCat(assetsPath: string): void {
  const path = join(dirname(assetsPath), "catalog.local.yaml");
  const info = statSync(path, { throwIfNoEntry: false });
  if (info === undefined) return;
  if (!info.isFile() || info.size > 1024 * 1024)
    finish(
      handled(1, [
        "error: catalog.local.yaml is not a readable regular file within the size limit",
        "action: repair the catalog and rerun failure",
      ]),
    );
  if (textOf(readBounded(path, 1024 * 1024), 1024 * 1024) === undefined)
    finish(
      handled(1, [
        "error: catalog.local.yaml is not valid UTF-8",
        "action: repair the catalog and rerun failure",
      ]),
    );
}

function expandUser(path: string, home: string | undefined): string {
  if (!path.startsWith("~")) return path;
  if ((path.length > 1 && path[1] !== "/") || home === undefined)
    return finish(
      handled(1, [
        "error: cannot expand the home directory",
        "action: pass an absolute --repo path and rerun failure",
      ]),
    );
  let user = home;
  while (user.endsWith("/")) user = user.slice(0, -1);
  return `${user}${path.slice(1)}` || "/";
}

export function resolveRepoDir(
  cwd: string,
  repo: string | undefined,
  env: Readonly<Record<string, string | undefined>>,
): string {
  if (repo === undefined || repo === "") return toplevel({ cwd, env }) ?? cwd;
  const dir = resolve(cwd, expandUser(repo, env.HOME));
  let isDir = false;
  try {
    isDir = statSync(dir).isDirectory();
  } catch {
    isDir = false;
  }
  if (!isDir)
    finish(
      handled(1, [
        "error: --repo must name an existing directory",
        "action: pass a valid --repo path and rerun failure",
      ]),
    );
  return dir;
}

export function resolveFrom(cwd: string, target: string): string {
  return resolve(cwd, target);
}

export function catalogFrom(cwd: string, target: string): string {
  // Keep path components for the filesystem to resolve through symlinks.
  return isAbsolute(target) ? target : `${cwd}/${target}`;
}

export function failureEvidence(
  msg: string,
  text: string,
): { error_excerpt: string; error_hash: string } {
  const line =
    msg
      .split(LINE_SPLIT)
      .map((l) => l.replace(EDGE_SPACE, ""))
      .find(Boolean) ?? "";
  if (
    INVISIBLE.test(line) ||
    INVISIBLE.test(text) ||
    NON_SPACE_CZ.test(line.replaceAll(" ", "")) ||
    !line.isWellFormed() ||
    !text.isWellFormed()
  )
    finish(
      handled(1, [
        "error: failure evidence contains unsupported characters",
        "action: remove control characters and rerun failure",
      ]),
    );
  const cleaned = handoffText(line.replace(PROMPTISH, "<prompt redacted>"), Number.MAX_SAFE_INTEGER)
    .replace(PATHISH, "<path>")
    .replace(REL_PATH, "<path>");
  const cps = Array.from(cleaned);
  const excerpt = cps.length <= 160 ? cleaned : `${cps.slice(0, 159).join("")}\u2026`;
  return {
    error_excerpt: excerpt,
    error_hash: createHash("sha256").update(text, "utf8").digest("hex"),
  };
}
