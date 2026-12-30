// Argparse-compatible flag parsing and usage errors for `failure`.
import { pyRepr } from "../../core/policy-text.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { skillFile } from "../../skill-dir.ts";
import { closestMatch } from "../ledger/log-refusals.ts";
import { usageError } from "../shared/argv.ts";
import { deferNow, finish, handled } from "../shared/result.ts";
import { isAscii, originalSelect, pyStrip } from "./failure-select.ts";

export type Parsed = {
  message: string;
  ref: string | undefined;
  role: string | undefined;
  repo: string | undefined;
  ledger: string | undefined;
  assets: string | undefined;
  catalog: string | undefined;
  provider: string | undefined;
  model: string | undefined;
  runId: string | undefined;
  now: string | undefined;
  known: string[];
  readOriginalSelect: ((env: NodeJS.ProcessEnv) => string[] | string) | undefined;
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
const VISIBLE_FLAGS: readonly string[] = [...VFLAGS, ...BFLAGS, "--help"];
const OPTIONS: readonly string[] = [...VISIBLE_FLAGS, "--repo-dir", "--idempotency-key"];
const FAILURE_USAGE = " (scale: --full --help)";
const ROLE_CHOICES = "implementer|reviewer|orchestrator";

const NEGATIVE_OR_DOT = pythonRegex("^-(?:[0-9]|\\.)");
const WHITESPACE = pythonRegex("\\s");

function guardSpecial(tok: string): void {
  if (tok === "--help" || tok.startsWith("-h")) deferNow("help needs Python");
}

function guardPreflight(argv: readonly string[]): void {
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i] ?? "";
    const eq = tok.indexOf("=");
    const flag = eq >= 0 ? tok.slice(0, eq) : tok;
    if (tok.startsWith("--ref") || flag === "--r" || flag === "--re") {
      const val = eq >= 0 ? tok.slice(eq + 1) : (argv[i + 1] ?? "");
      if (val.includes("://")) deferNow("--ref URL needs Python");
    }
    const isAttachedVflag = eq >= 0 && VFLAGS.has(flag === "--repo-dir" ? "--repo" : flag);
    const isSelectVal = i > 0 && argv[i - 1] === "--select";
    if (
      !isAttachedVflag &&
      tok.startsWith("-") &&
      (tok.startsWith("-=") ||
        NEGATIVE_OR_DOT.test(tok) ||
        (!isSelectVal && (WHITESPACE.test(tok) || !isAscii(tok))))
    )
      deferNow("ambiguous dash token needs Python");
  }
}

function selectValueIsPositional(value: string): boolean {
  const flag = value.split("=", 1)[0] ?? "";
  return (
    !value.startsWith("-h") &&
    value.includes(" ") &&
    !OPTIONS.some((option) => option.startsWith(flag))
  );
}

function failureUsageError(problem: string): never {
  return finish(handled(2, [], usageError("failure", FAILURE_USAGE, problem)));
}

function flagHints(tokens: readonly string[]): string[] {
  const hints: string[] = [];
  const seen = new Set<string>();
  for (const token of tokens) {
    const flag = token.split("=", 1)[0] ?? "";
    if (!flag.startsWith("--") || flag === "--") continue;
    const match = closestMatch(flag, VISIBLE_FLAGS, 0.8);
    const hint =
      match !== undefined
        ? `unknown flag ${pyRepr(flag)}; did you mean ${pyRepr(match)}?`
        : `see python3 ${skillFile("scripts/orch.py")} failure --help for supported flags`;
    if (!seen.has(hint)) {
      seen.add(hint);
      hints.push(hint);
    }
  }
  return hints;
}

function unrecognizedError(extras: readonly string[]): never {
  const stderr = [
    "usage: orch.py [-h] <command> ...",
    `orch.py: error: unrecognized arguments: ${extras.join(" ")}`,
    ...flagHints(extras),
  ].join("\n");
  return finish(handled(2, [], `${stderr}\n`));
}

function checkRoleOrPath(name: string, val: string): void {
  if (name === "--role" && !ROLES.has(val)) {
    if (closestMatch(val, [...ROLES]) !== undefined) deferNow(`invalid --role ${val}`);
    failureUsageError(
      `argument --role: invalid choice: ${pyRepr(val)}; valid values: ${ROLE_CHOICES}`,
    );
  }
  if (name === "--repo" || name === "--ledger" || name === "--assets" || name === "--catalog") {
    if (pyStrip(val) === "") deferNow("empty path needs Python");
    if (name !== "--catalog" && !isAscii(val)) deferNow("non-ASCII path needs Python");
  }
}

function storeValue(
  rawFlag: string,
  name: string,
  val: string | undefined,
  vals: Map<string, string>,
  known: string[],
  attached: boolean,
): void {
  const label = rawFlag === "--repo" ? "--repo/--repo-dir" : rawFlag;
  if (val === undefined) failureUsageError(`argument ${label}: expected one argument`);
  const catalogPath = name === "--catalog" && (attached || val === "-");
  if (
    val.startsWith("-") &&
    !catalogPath &&
    !(name === "--select" && (attached || selectValueIsPositional(val)))
  ) {
    if (val === "-") deferNow(`flag ${name} needs Python`);
    if (!attached) failureUsageError(`argument ${label}: expected one argument`);
    if (name !== "--role") deferNow(`flag ${name} needs Python`);
  }
  if (val.includes("\ufffd")) deferNow("non-UTF-8 argument needs Python");
  if (name === "--ref" && val.includes("://")) deferNow("--ref URL needs Python");
  checkRoleOrPath(name, val);
  if (name === "--known") known.push(val);
  else vals.set(name, val);
}

function isUnattachedLongSelect(attached: boolean, name: string, val: string | undefined): boolean {
  return !attached && name === "--select" && val !== undefined && val.startsWith("--");
}

function checkParsedArgs(
  pos: readonly string[],
  vals: ReadonlyMap<string, string>,
  extras: readonly string[],
  unknownLongs: readonly string[],
): void {
  const missing: string[] = [];
  if (pos.length === 0) missing.push("message");
  if (!vals.has("--ref")) missing.push("--ref");
  if (missing.length > 0) {
    let problem = `the following arguments are required: ${missing.join(", ")}`;
    if (unknownLongs.length > 0) {
      problem +=
        `\nunrecognized arguments: ${unknownLongs.join(" ")}` +
        flagHints(unknownLongs)
          .map((hint) => `\n${hint}`)
          .join("");
    }
    failureUsageError(problem);
  }
  if (extras.length > 0) unrecognizedError(extras);
}

export function parseArgs(argv: readonly string[]): Parsed {
  guardPreflight(argv);
  const vals = new Map<string, string>();
  const [known, flags, pos]: [string[], Set<string>, string[]] = [[], new Set(), []];
  const [extras, unknownLongs]: [string[], string[]] = [[], []];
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
      const attached = eq >= 0;
      const val = attached ? tok.slice(eq + 1) : argv[++i];
      storeValue(flag, name, val, vals, known, attached);
      if (isUnattachedLongSelect(attached, name, val)) unknownLongs.push(val ?? "");
      continue;
    }
    if (tok.startsWith("-")) {
      if (tok === "--" || tok === "-") deferNow(`unsupported flag ${tok}`);
      if (flag.startsWith("--") && OPTIONS.some((opt) => opt.startsWith(flag)))
        deferNow(`unsupported flag ${tok}`);
      extras.push(tok);
      if (flag.startsWith("--")) unknownLongs.push(tok);
      continue;
    }
    pos.push(tok);
    if (pos.length > 1) extras.push(tok);
  }
  checkParsedArgs(pos, vals, extras, unknownLongs);
  const select = vals.get("--select");
  return {
    message: pos[0] ?? "",
    ref: vals.get("--ref"),
    role: vals.get("--role"),
    repo: vals.get("--repo"),
    ledger: vals.get("--ledger"),
    assets: vals.get("--assets"),
    catalog: vals.get("--catalog"),
    provider: vals.get("--provider"),
    model: vals.get("--model"),
    runId: vals.get("--run-id"),
    now: vals.get("--now"),
    known,
    readOriginalSelect: select === undefined ? undefined : (env) => originalSelect(select, env),
    dryRun: flags.has("--dry-run"),
    longRunning: flags.has("--long-running"),
    full: flags.has("--full"),
  };
}
