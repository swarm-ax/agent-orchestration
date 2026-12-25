import { createHash } from "node:crypto";
import { lstatSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { parseYaml } from "../../core/entry.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { flagStamp, localStamp } from "../ledger/clock.ts";
import { toplevel } from "../ledger/log-repo.ts";
import { readBounded, textOf } from "../ops/files.ts";
import { handoffText } from "../plans/handoff-text.ts";
import { deferNow } from "../shared/result.ts";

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
  if (tok === "--select" || tok.startsWith("--select=")) deferNow("--select needs Python");
  if (tok === "--catalog" || tok.startsWith("--catalog="))
    deferNow("custom --catalog needs Python");
  if (tok === "--help" || tok === "-h") deferNow("help needs Python");
}

function storeValue(
  name: string,
  val: string | undefined,
  vals: Map<string, string>,
  known: string[],
): void {
  if (val === undefined || val.startsWith("-")) deferNow(`flag ${name} needs Python`);
  if (val.includes("\ufffd")) deferNow("non-UTF-8 argument needs Python");
  if (name === "--known") known.push(val);
  else if (vals.has(name)) deferNow(`repeated flag ${name}`);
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
    const name = eq >= 0 ? tok.slice(0, eq) : tok;
    if (VFLAGS.has(name)) {
      storeValue(name, eq >= 0 ? tok.slice(eq + 1) : argv[++i], vals, known);
      continue;
    }
    if (tok.startsWith("-")) deferNow(`unsupported flag ${tok}`);
    pos.push(tok);
  }
  if (pos.length !== 1) deferNow("failure positional args need Python");
  if ((vals.get("--ref") ?? "") === "") deferNow("missing --ref needs Python");
  const role = vals.get("--role");
  if (role !== undefined && !ROLES.has(role)) deferNow(`invalid --role ${role}`);
  return {
    message: pos[0] ?? "",
    ref: vals.get("--ref"),
    role,
    repo: vals.get("--repo"),
    ledger: vals.get("--ledger"),
    assets: vals.get("--assets"),
    provider: vals.get("--provider"),
    model: vals.get("--model"),
    runId: vals.get("--run-id"),
    now: vals.get("--now"),
    known,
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
  if (lstatSync(path, { throwIfNoEntry: false }) === undefined) return;
  const raw = textOf(readBounded(path, 1024 * 1024), 1024 * 1024);
  if (raw === undefined) deferNow("catalog.local.yaml needs Python");
  const parsed = parseYaml(raw);
  if (
    parsed instanceof Map &&
    (parsed.has("refusal_text_patterns") || parsed.has("refusal_patterns"))
  )
    deferNow("catalog.local.yaml refusal patterns need Python");
}

export function resolveRepoDir(
  cwd: string,
  repo: string | undefined,
  env: Readonly<Record<string, string | undefined>>,
): string {
  if (repo === undefined || repo === "") return toplevel({ cwd, env }) ?? cwd;
  if (repo.startsWith("~")) deferNow("~ in --repo needs Python");
  const dir = resolve(cwd, repo);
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
