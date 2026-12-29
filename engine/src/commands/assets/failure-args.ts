import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { pythonRegex } from "../../parity/regex.ts";
import { flagStamp, localStamp } from "../ledger/clock.ts";
import { toplevel } from "../ledger/log-repo.ts";
import { readBounded, textOf } from "../ops/files.ts";
import { handoffText } from "../plans/handoff-text.ts";
import { deferNow } from "../shared/result.ts";
import { isAscii, originalSelect, pyStrip } from "./failure-select.ts";

export type FailureEnv = {
  cwd: string;
  assetsPath: string;
  env: Readonly<Record<string, string | undefined>>;
  skillVersion: string;
  now?: () => Date;
  durable?: boolean;
};

export type Parsed = {
  message: string;
  ref: string | undefined;
  role: string | undefined;
  repo: string | undefined;
  ledger: string | undefined;
  assets: string | undefined;
  provider: string | undefined;
  model: string | undefined;
  runId: string | undefined;
  now: string | undefined;
  known: string[];
  readOriginalSelect: (() => string[] | string) | undefined;
  dryRun: boolean;
  longRunning: boolean;
  full: boolean;
};

const ROLES = new Set(["implementer", "reviewer", "orchestrator"]);
const VFLAGS = new Set([
  "--ref",
  "--role",
  "--repo",
  "--ledger",
  "--assets",
  "--provider",
  "--model",
  "--run-id",
  "--now",
  "--known",
  "--catalog",
  "--select",
]);
const BFLAGS = new Set(["--dry-run", "--long-running", "--full"]);
const OPTIONS = [...VFLAGS, ...BFLAGS, "--repo-dir", "--help", "--idempotency-key"];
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

function guardSpecial(tok: string): void {
  if (tok === "--catalog" || tok.startsWith("--catalog="))
    deferNow("custom --catalog needs Python");
  if (tok === "--help" || tok === "-h") deferNow("help needs Python");
}

function selectValueIsPositional(value: string): boolean {
  const flag = value.split("=", 1)[0] ?? "";
  return (
    !value.startsWith("-h") &&
    value.includes(" ") &&
    !OPTIONS.some((option) => option.startsWith(flag))
  );
}

function storeValue(
  name: string,
  val: string | undefined,
  vals: Map<string, string>,
  known: string[],
  attached: boolean,
): void {
  if (val === undefined) deferNow(`flag ${name} needs Python`);
  if (val.startsWith("-") && !(name === "--select" && (attached || selectValueIsPositional(val))))
    deferNow(`flag ${name} needs Python`);
  if (val.includes("\ufffd")) deferNow("non-UTF-8 argument needs Python");
  if (name === "--ref" && val.includes("://")) deferNow("--ref URL needs Python");
  if (name === "--role" && !ROLES.has(val)) deferNow(`invalid --role ${val}`);
  if (name === "--repo" || name === "--ledger" || name === "--assets") {
    if (pyStrip(val) === "") deferNow("empty path needs Python");
    if (!isAscii(val)) deferNow("non-ASCII path needs Python");
  }
  if (name === "--known") known.push(val);
  else vals.set(name, val);
}

export function parseArgs(argv: readonly string[]): Parsed {
  const vals = new Map<string, string>();
  const [known, flags, pos]: [string[], Set<string>, string[]] = [[], new Set(), []];
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i] ?? "";
    if (tok.includes("\ufffd")) deferNow("non-UTF-8 argument needs Python");
    guardSpecial(tok);
    if (BFLAGS.has(tok)) {
      flags.add(tok);
      continue;
    }
    const eq = tok.indexOf("=");
    const flag = eq >= 0 ? tok.slice(0, eq) : tok;
    const name = flag === "--repo-dir" ? "--repo" : flag;
    if (VFLAGS.has(name)) {
      const val = eq >= 0 ? tok.slice(eq + 1) : argv[++i];
      storeValue(name, val, vals, known, eq >= 0);
      continue;
    }
    if (tok.startsWith("-")) deferNow(`unsupported flag ${tok}`);
    pos.push(tok);
  }
  if (pos.length !== 1) deferNow("failure positional args need Python");
  if ((vals.get("--ref") ?? "") === "") deferNow("missing --ref needs Python");
  const select = vals.get("--select");
  return {
    message: pos[0] ?? "",
    ref: vals.get("--ref"),
    role: vals.get("--role"),
    repo: vals.get("--repo"),
    ledger: vals.get("--ledger"),
    assets: vals.get("--assets"),
    provider: vals.get("--provider"),
    model: vals.get("--model"),
    runId: vals.get("--run-id"),
    now: vals.get("--now"),
    known,
    readOriginalSelect: select === undefined ? undefined : () => originalSelect(select),
    dryRun: flags.has("--dry-run"),
    longRunning: flags.has("--long-running"),
    full: flags.has("--full"),
  };
}

export function nowOf(
  raw: string | undefined,
  env: FailureEnv,
): { ts: string; ms: number; off: number } {
  if (raw === undefined && env.env.TZ !== process.env.TZ) deferNow("TZ differs from process TZ");
  const ts = raw === undefined ? localStamp(env.now?.() ?? new Date()) : flagStamp(raw);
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
  if (!info.isFile() || info.size > 1024 * 1024) deferNow("catalog.local.yaml needs Python");
  if (textOf(readBounded(path, 1024 * 1024), 1024 * 1024) === undefined)
    deferNow("catalog.local.yaml needs Python");
}

function expandUser(path: string, home: string | undefined): string {
  if (!path.startsWith("~")) return path;
  if ((path.length > 1 && path[1] !== "/") || home === undefined)
    return deferNow("expanduser needs the password database");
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
  if (!isDir) deferNow("missing --repo directory needs Python");
  return dir;
}

export function resolveFrom(cwd: string, target: string): string {
  return resolve(cwd, target);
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
    deferNow("non-printable or non-UTF-8 evidence needs Python");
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
