import { offeredPairs } from "../../commands-routing/inputs.ts";
import {
  guarded as guardedRouting,
  handled as handledRouting,
} from "../../commands-routing/types.ts";
import { strip } from "../../core/yaml.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { stripUrlCredentials } from "../../plan-catalog/ref-credentials.ts";
import { deferNow, finish, guarded, handled, type CommandResult } from "../shared/result.ts";
import {
  invalidArgument,
  invalidExplicitArgument,
  invalidKind,
  VALID_KINDS,
  validatePathValue,
} from "./followups-argument-errors.ts";
import { rejectUnknown } from "./followups-read.ts";
import { detectHarness } from "./provider-aliases.ts";

export function readDiscovery(
  raw: string | undefined,
  env: NodeJS.ProcessEnv,
  cwd: string,
): { available: string[] | undefined; harness: string | undefined } {
  const source = { capabilities: false };
  let pairs: string[] | undefined;
  if (raw?.startsWith("@") === true) {
    const result = guardedRouting(() => {
      pairs = offeredPairs(
        raw,
        { cwd, assetsPath: "", repoRoot: "", env },
        "followups",
        undefined,
        source,
      );
      return handledRouting(0, []);
    });
    if (result.kind === "defer") finish({ status: "defer", reason: result.reason });
    if (result.exitCode !== 0)
      finish({
        status: "handled",
        exitCode: result.exitCode,
        stdout: result.stdout,
        stderr: result.stderr,
      });
  } else {
    pairs = raw?.split(",").map(strip).filter(Boolean);
  }
  const harness = detectHarness(env, source.capabilities);
  return { available: pairs, harness };
}

const refAdvisory = "advisory: removed URL credentials or forge query/fragment from --ref\n";

function cleanRefArgs(argv: readonly string[]): {
  argv: readonly string[];
  changed: boolean;
} {
  const safe = [...argv];
  let changed = false;
  for (let i = 1; i < safe.length; i++) {
    const token = safe[i] ?? "";
    if (token === "--") break;
    const inline = token.startsWith("--ref=");
    if (token !== "--ref" && !inline) continue;
    if (!inline) i++;
    const value = inline ? token.slice(6) : safe[i];
    if (value === undefined || (!inline && value.startsWith("-"))) continue;
    let clean: string;
    try {
      clean = stripUrlCredentials(value);
    } catch {
      invalidArgument("invalid --ref URL; supply a valid URL without credentials");
    }
    if (value === clean) continue;
    safe[i] = inline ? "--ref=" + clean : clean;
    changed = true;
  }
  return { argv: safe, changed };
}

export function withFollowupRefs(
  argv: readonly string[],
  run: (safe: readonly string[]) => CommandResult,
): CommandResult {
  const safe = cleanRefArgs(argv);
  const result = guarded(() => run(safe.argv));
  if (!safe.changed || result.status !== "handled") return result;
  return {
    status: "handled",
    exitCode: result.exitCode,
    stdout: result.stdout,
    stderr: refAdvisory + result.stderr,
  };
}

type Op = "add" | "done" | "rekey" | "expire" | "stale" | "restore" | "list";
export type Args = { vals: Map<string, string>; flags: Set<string>; op: Op };
const OPS = new Set(["--add", "--expire", "--done", "--rekey", "--stale", "--restore"]);
const BOOL = new Set("--add --expire --on-recovery --due --full --stale".split(" "));
const VAL = new Set(
  "--assets --catalog --ledger --now --done --rekey --entry --kind --ref --needs --after --plans-dir --available --restore".split(
    " ",
  ),
);
const options = [...BOOL, ...VAL, "--help", "--idempotency-key"];
const negativeNumber = pythonRegex(String.raw`^-\.?\d`);

/** Python 3.14 argparse recognizes option spellings before applying its value exceptions. */
function isValue(token: string): boolean {
  if (!token.startsWith("-") || token === "-") return true;
  if (token === "--" || token.startsWith("-h")) return false;
  const name = token.split("=", 1)[0] ?? "";
  if (name.startsWith("--") && options.some((option) => option.startsWith(name))) return false;
  return negativeNumber.test(token) || token.includes(" ");
}

function correctedKind(
  argv: readonly string[],
  at: number,
  inline: boolean,
  match: string,
): string[] | undefined {
  const corrected = [...argv];
  corrected[inline ? at : at + 1] = inline ? `--kind=${match}` : match;
  const validation = guarded(() => {
    parseArgs(corrected, false);
    return handled(0, []);
  });
  return validation.status === "handled" && validation.exitCode === 0 ? corrected : undefined;
}

function rememberOperation(flag: string, ops: Set<string>): void {
  if (!OPS.has(flag)) return;
  for (const previous of ops)
    if (previous !== flag)
      invalidArgument(`argument ${flag}: not allowed with argument ${previous}`);
  ops.add(flag);
}

function readFlag(
  argv: readonly string[],
  i: number,
  vals: Map<string, string>,
  flags: Set<string>,
  ops: Set<string>,
  suggest: boolean,
): number {
  const tok = argv[i] ?? "";
  const eq = tok.indexOf("=");
  const flag = eq === -1 ? tok : tok.slice(0, eq);
  if (BOOL.has(flag)) {
    if (eq !== -1) invalidExplicitArgument(flag, tok.slice(eq + 1));
    rememberOperation(flag, ops);
    flags.add(flag);
    return i;
  }
  if (!VAL.has(flag)) deferNow(`unsupported flag ${flag}`);
  const val = eq === -1 ? argv[i + 1] : tok.slice(eq + 1);
  if (val === undefined || (eq === -1 && !isValue(val)))
    invalidArgument(`argument ${flag}: expected one argument`);
  validatePathValue(flag, val);
  if (flag === "--kind" && !VALID_KINDS.includes(val))
    invalidKind(val, suggest ? (match) => correctedKind(argv, i, eq !== -1, match) : undefined);
  rememberOperation(flag, ops);
  if (flag === "--needs" && val === "") vals.delete(flag);
  else vals.set(flag, val);
  return eq === -1 ? i + 1 : i;
}
export function parseArgs(argv: readonly string[], suggest = true): Args {
  const unknown: string[] = [];
  const vals = new Map<string, string>();
  const flags = new Set<string>();
  const ops = new Set<string>();
  for (let i = 1; i < argv.length; i++) {
    const tok = argv[i] ?? "";
    const flag = tok.split("=")[0] ?? "";
    if (["--archive", "--all", "--provider"].includes(flag)) {
      unknown.push(tok);
      while (argv[i + 1] !== undefined && argv[i + 1]?.startsWith("-") === false)
        unknown.push(argv[++i] ?? "");
    } else i = readFlag(argv, i, vals, flags, ops, suggest);
  }
  if (unknown.length) rejectUnknown(unknown);
  const selected = ops.values().next().value;
  const op =
    selected === undefined ||
    (["--done", "--restore"].includes(selected) && vals.get(selected) === "")
      ? "list"
      : (selected.slice(2) as Op);
  return { vals, flags, op };
}
