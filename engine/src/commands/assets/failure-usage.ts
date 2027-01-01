// Argparse-compatible flag parsing and usage errors for `failure`.
import { pyRepr } from "../../core/policy-text.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { stripUrlCredentials } from "../../plan-catalog/ref-credentials.ts";
import { requirePythonKey } from "../../rpc-key-validation.ts";
import { closestMatch } from "../ledger/log-refusals.ts";
import { usageError } from "../shared/argv.ts";
import { helpText } from "../shared/help.ts";
import { finish, guarded, handled, type CommandResult } from "../shared/result.ts";
import { severityGuidance } from "../shared/severity-guidance.ts";
import { originalSelect, pyStrip } from "./failure-select.ts";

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
const VALUE_FLAGS = [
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
];
const KEY_FLAG = "--idempotency-key";
const VFLAGS = new Set([...VALUE_FLAGS, KEY_FLAG]);
const BFLAGS = new Set(["--dry-run", "--long-running", "--full"]);
const VISIBLE_FLAGS: readonly string[] = [...VALUE_FLAGS, ...BFLAGS, "--help"];
const OPTIONS: readonly string[] = [...VISIBLE_FLAGS, "--repo-dir", KEY_FLAG];
const FAILURE_USAGE = " (scale: --full --help)";
const ROLE_CHOICES = "implementer|reviewer|orchestrator";

const NEGATIVE = pythonRegex("^-(?:[0-9]+|[0-9]*\\.[0-9]+)\\Z");

function guardHelp(token: string, flag: string, scale: (() => string) | undefined): void {
  if (flag !== "--help" && !token.startsWith("-h")) return;
  if ((flag === "--help" && token.includes("=")) || token.startsWith("-h="))
    failureUsageError("argument -h/--help: ignored explicit argument");
  const text = helpText("failure", ["--help"], process.env, false) ?? "";
  const stdout = scale === undefined ? text : `${text}\n${scale()}\n`;
  finish({ status: "handled", exitCode: 0, stdout, stderr: "" });
}

function safeFailureArgs(input: readonly string[]): string[] {
  const argv = [...input];
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i] ?? "";
    const eq = tok.indexOf("=");
    const flag = eq >= 0 ? tok.slice(0, eq) : tok;
    if (tok.startsWith("--ref") || flag === "--r" || flag === "--re") {
      const val = eq >= 0 ? tok.slice(eq + 1) : (argv[i + 1] ?? "");
      if (val.includes("://")) {
        let safe: string;
        try {
          safe = stripUrlCredentials(val);
        } catch {
          return failureUsageError("invalid reference URL");
        }
        if (eq >= 0) argv[i] = `${flag}=${safe}`;
        else if (i + 1 < argv.length) argv[i + 1] = safe;
      }
    }
  }
  return argv;
}

export function withFailureRefs(
  input: readonly string[],
  run: (safe: readonly string[]) => CommandResult,
): CommandResult {
  return guarded(() => {
    const safe = safeFailureArgs(input);
    const result = guarded(() => run(safe));
    if (result.status !== "handled" || !safe.some((arg, i) => arg !== input[i])) return result;
    const advisory = "advisory: removed URL credentials or forge query/fragment from --ref\n";
    return {
      status: "handled",
      exitCode: result.exitCode,
      stdout: result.stdout,
      stderr: advisory + result.stderr,
    };
  });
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
        : "see orch failure --help for supported flags";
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
    failureUsageError(
      `argument --role: invalid choice: ${pyRepr(val)}; valid values: ${ROLE_CHOICES}`,
    );
  }
  if (name === "--repo" || name === "--ledger" || name === "--assets" || name === "--catalog") {
    if (pyStrip(val) === "")
      finish(
        handled(1, [
          `error: ${name} requires a non-empty path`,
          `action: pass a valid ${name} path and rerun failure`,
        ]),
      );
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
    if (!attached && val !== "-" && !NEGATIVE.test(val) && !selectValueIsPositional(val))
      failureUsageError(`argument ${label}: expected one argument`);
  }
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

function resolveFlag(flag: string): string {
  const candidates =
    flag.startsWith("--") && !OPTIONS.includes(flag)
      ? OPTIONS.filter((opt) => opt.startsWith(flag))
      : [];
  if (candidates.length > 1) failureUsageError(`ambiguous option: ${flag}`);
  return candidates.length === 1 ? (candidates[0] ?? flag) : flag;
}

function isUnknownOption(token: string): boolean {
  return token.startsWith("-") && token !== "-" && !NEGATIVE.test(token) && !token.includes(" ");
}

export function parseArgs(
  input: readonly string[],
  scope?: { cwd: string; assetsPath: string; env: NodeJS.ProcessEnv },
): Parsed {
  const argv = safeFailureArgs(input);
  const scale =
    scope !== undefined && argv.includes("--full")
      ? () => severityGuidance(argv, scope.env, scope.cwd, scope.assetsPath)
      : undefined;
  const vals = new Map<string, string>();
  const [known, flags, pos]: [string[], Set<string>, string[]] = [[], new Set(), []];
  const [extras, unknownLongs]: [string[], string[]] = [[], []];
  let positionalOnly = false;
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i] ?? "";
    if (positionalOnly) {
      pos.push(tok);
      if (pos.length > 1) extras.push(tok);
      continue;
    }
    if (tok === "--") {
      positionalOnly = true;
      continue;
    }
    if (BFLAGS.has(tok)) {
      flags.add(tok);
      continue;
    }
    const eq = tok.indexOf("=");
    const flag = eq >= 0 ? tok.slice(0, eq) : tok;
    const resolved = resolveFlag(flag);
    guardHelp(tok, resolved, scale);
    const name = resolved === "--repo-dir" ? "--repo" : resolved;
    if (BFLAGS.has(name)) {
      if (eq >= 0) failureUsageError(`argument ${resolved}: does not take a value`);
      flags.add(name);
      continue;
    }
    if (VFLAGS.has(name)) {
      const attached = eq >= 0;
      const val = attached ? tok.slice(eq + 1) : argv[++i];
      storeValue(flag, name, val, vals, known, attached);
      if (isUnattachedLongSelect(attached, name, val)) unknownLongs.push(val ?? "");
      continue;
    }
    if (isUnknownOption(tok)) {
      extras.push(tok);
      if (flag.startsWith("--")) unknownLongs.push(tok);
      continue;
    }
    pos.push(tok);
    if (pos.length > 1) extras.push(tok);
  }
  checkParsedArgs(pos, vals, extras, unknownLongs);
  requirePythonKey(vals.get(KEY_FLAG));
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
