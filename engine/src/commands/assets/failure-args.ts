import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

import { pythonRegex } from "../../parity/regex.ts";
import { flagStamp, localStamp } from "../ledger/clock.ts";
import { toplevel } from "../ledger/log-repo.ts";
import { readBounded, textOf } from "../ops/files.ts";
import { handoffText } from "../plans/handoff-text.ts";
import { finish, handled } from "../shared/result.ts";
export { parseArgs, withFailureRefs, type Parsed } from "./failure-usage.ts";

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
const NON_PRINTABLE = pythonRegex(String.raw`(?! )[\p{C}\p{Z}]`, "g");
const DATE_STAMP = pythonRegex(
  String.raw`^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2})(\d{2})\Z`,
);

function requestStamp(now: Date, tz: string | undefined): string {
  if (tz === undefined && process.env.TZ === undefined) return localStamp(now);
  const seconds = String(Math.floor(now.getTime() / 1000));
  const when = process.platform === "darwin" ? ["-r", seconds] : ["-d", "@" + seconds];
  const result = spawnSync("date", [...when, "+%Y-%m-%dT%H:%M:%S%z"], {
    encoding: "utf8",
    timeout: 2000,
    env: { TZ: tz, LC_ALL: "C", PATH: "/usr/bin:/bin" },
  });
  const stamp = result.status === 0 ? DATE_STAMP.exec(result.stdout.trim()) : null;
  if (stamp === null)
    return finish(
      handled(1, [
        `error: could not read local time for TZ=${tz === undefined ? "(unset)" : JSON.stringify(tz)}`,
        "action: check the system date command and TZ, then rerun failure",
      ]),
    );
  return `${stamp[1]}:${stamp[2]}`;
}

export function nowOf(
  raw: string | undefined,
  env: FailureEnv,
): { ts: string; ms: number; off: number } {
  const now = env.now?.() ?? new Date();
  const ts = raw === undefined ? requestStamp(now, env.env.TZ) : flagStamp(raw);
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
  let info;
  try {
    info = statSync(path, { throwIfNoEntry: false });
    if (info === undefined) return;
  } catch {
    // Report stat failures with the same path as read failures.
  }
  const limit = 1024 * 1024;
  const data =
    info !== undefined && info.isFile() && info.size <= limit ? readBounded(path, limit) : "error";
  if (typeof data === "string" || data.length > limit)
    finish(
      handled(1, [
        `error: ${JSON.stringify(path)} is not a readable regular file within the size limit`,
        "action: repair the catalog and rerun failure",
      ]),
    );
  if (textOf(data, limit) === undefined)
    finish(
      handled(1, [
        `error: ${JSON.stringify(path)} is not valid UTF-8`,
        "action: repair the catalog and rerun failure",
      ]),
    );
}

function expandUser(path: string, home: string | undefined): string {
  if (!path.startsWith("~")) return path;
  if ((path.length > 1 && path[1] !== "/") || home === undefined)
    return finish(
      handled(1, [
        `error: cannot expand --repo ${JSON.stringify(path)}`,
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
        `error: --repo path ${JSON.stringify(dir)} must name an existing directory`,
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
  const cleaned = handoffText(line.replace(PROMPTISH, "<prompt redacted>"), Number.MAX_SAFE_INTEGER)
    .replaceAll(NON_PRINTABLE, "")
    .replace(PATHISH, "<path>")
    .replace(REL_PATH, "<path>");
  const cps = Array.from(cleaned);
  const excerpt = cps.length <= 160 ? cleaned : `${cps.slice(0, 159).join("")}\u2026`;
  return {
    error_excerpt: excerpt,
    error_hash: createHash("sha256").update(text, "utf8").digest("hex"),
  };
}
