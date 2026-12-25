import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { parseYaml } from "../../core/entry.ts";
import { strip } from "../../core/yaml.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { flagStamp, localStamp } from "../ledger/clock.ts";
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
const LINE_SPLIT = pythonRegex(String.raw`\r?\n`, "g");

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
  if (name === "--known") known.push(val);
  else if (vals.has(name)) deferNow(`repeated flag ${name}`);
  else vals.set(name, val);
}

export function parseArgs(argv: readonly string[]): Parsed {
  const vals = new Map<string, string>();
  const [known, flags, pos]: [string[], Set<string>, string[]] = [[], new Set(), []];
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i] ?? "";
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
  const raw = textOf(
    readBounded(join(dirname(assetsPath), "catalog.local.yaml"), 1024 * 1024),
    1024 * 1024,
  );
  const parsed = raw === undefined ? undefined : parseYaml(raw);
  if (parsed instanceof Map && parsed.has("refusal_text_patterns"))
    deferNow("catalog.local.yaml refusal_text_patterns needs Python");
}

export function resolveRepoDir(cwd: string, repo: string | undefined): string {
  const dir = repo === undefined ? cwd : resolve(cwd, repo);
  if (repo !== undefined && !existsSync(dir)) deferNow("missing --repo directory needs Python");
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
      .map((l) => strip(l))
      .find(Boolean) ?? "";
  const cleaned = handoffText(line.replace(PROMPTISH, "<prompt redacted>"), Number.MAX_SAFE_INTEGER)
    .replace(PATHISH, "<path>")
    .replace(REL_PATH, "<path>");
  const excerpt = cleaned.length <= 160 ? cleaned : `${cleaned.slice(0, 159)}\u2026`;
  return {
    error_excerpt: excerpt,
    error_hash: createHash("sha256").update(text, "utf8").digest("hex"),
  };
}
